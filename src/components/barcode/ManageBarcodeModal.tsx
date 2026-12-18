import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Loader2,
  Lock,
  Printer,
  QrCode,
  ScanBarcode,
  Sparkles,
  X,
} from 'lucide-react';
import type { BarcodeFormat, CustomPermissionsMap, Item, UserRole } from '../../types';
import { assignItemBarcodeTransaction } from '../../services/restaurantService';
import {
  ALL_BARCODE_FORMATS,
  BARCODE_FORMAT_LABELS,
  BARCODE_PACKAGE_UNIT_PRESETS,
  collectExistingBarcodes,
  computeConvertedStockQuantity,
  detectBarcodeFormat,
  findBarcodeConflictItem,
  formatPackConversionSummary,
  generateInternalItemCode,
  generateStoqoQrPayload,
  generateUniqueStoqoCode128,
  generateUniqueStoqoEan13,
  normalizeBarcodeValue,
  validateBarcodeByFormat,
} from '../../utils/barcodeUtils';
import { canRegisterItemBarcode, canReplaceExistingBarcode } from '../../utils/rbac';
import { primeCameraStreamFromUserGesture } from '../../utils/cameraScannerUtils';
import { unlockScannerAudio } from '../../utils/scannerSound';
import { BarcodeSvgPreview } from './BarcodeSvgPreview';
import { MobileBarcodeScannerModal } from './MobileBarcodeScannerModal';

interface ManageBarcodeModalProps {
  isOpen: boolean;
  item: Item | null;
  allItems: Item[];
  restaurantId: string;
  actorUid: string;
  actorName: string;
  actorRole: UserRole | null;
  actorPermissions?: CustomPermissionsMap | null;
  onClose: () => void;
  onSaved: (updatedItem: Partial<Item> & { id: string }) => void;
  onOpenPrintLabel: (item: Item) => void;
}

export const ManageBarcodeModal: React.FC<ManageBarcodeModalProps> = ({
  isOpen,
  item,
  allItems,
  restaurantId,
  actorUid,
  actorName,
  actorRole,
  actorPermissions,
  onClose,
  onSaved,
  onOpenPrintLabel,
}) => {
  const [barcodeInput, setBarcodeInput] = useState('');
  const [format, setFormat] = useState<BarcodeFormat>('EAN13');
  const [internalItemCode, setInternalItemCode] = useState('');
  const [packageUnitLabel, setPackageUnitLabel] = useState('packet');
  const [customPackUnit, setCustomPackUnit] = useState('');
  const [useCustomPackUnit, setUseCustomPackUnit] = useState(false);
  const [conversionFactorInput, setConversionFactorInput] = useState('1');
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const hasExistingBarcode = Boolean(item?.barcode && item.barcode.trim());
  const canRegister = canRegisterItemBarcode(actorRole, actorPermissions);
  const canReplace = canReplaceExistingBarcode(actorRole, actorPermissions);
  const isBarcodeLockedForUser = hasExistingBarcode && !canReplace;

  useEffect(() => {
    if (!isOpen || !item) return;
    const existingCode = (item.barcode || '').trim();
    const existingFmt =
      item.barcodeFormat || (existingCode ? detectBarcodeFormat(existingCode) : 'EAN13');
    setBarcodeInput(existingCode);
    setFormat(existingFmt);
    setInternalItemCode(item.internalItemCode || generateInternalItemCode(item.name));

    const packUnit = (item.packageUnitLabel || '').trim() || item.unit || 'packet';
    const isPreset = BARCODE_PACKAGE_UNIT_PRESETS.some(
      (p) => p.value.toLowerCase() === packUnit.toLowerCase()
    );
    if (isPreset) {
      const matched = BARCODE_PACKAGE_UNIT_PRESETS.find(
        (p) => p.value.toLowerCase() === packUnit.toLowerCase()
      )!;
      setPackageUnitLabel(matched.value);
      setUseCustomPackUnit(false);
      setCustomPackUnit('');
    } else {
      setPackageUnitLabel('__custom__');
      setUseCustomPackUnit(true);
      setCustomPackUnit(packUnit);
    }

    setConversionFactorInput(
      String(
        Number(item.packageConversionFactor) > 0
          ? Number(item.packageConversionFactor)
          : 1
      )
    );
    setErrorMsg(null);
    setIsScannerOpen(false);
  }, [isOpen, item]);

  const existingBarcodesSet = useMemo(() => collectExistingBarcodes(allItems), [allItems]);

  const resolvedPackUnit = useCustomPackUnit
    ? customPackUnit.trim() || item?.unit || 'pack'
    : packageUnitLabel;

  const parsedFactor = Number(conversionFactorInput);
  const validFactor = Number.isFinite(parsedFactor) && parsedFactor > 0 ? parsedFactor : 0;

  const conflictItem = useMemo(() => {
    if (!item || !barcodeInput.trim()) return null;
    return findBarcodeConflictItem(allItems, barcodeInput, item.id);
  }, [allItems, barcodeInput, item]);

  const formatValidation = useMemo(() => {
    if (!barcodeInput.trim()) return { valid: false, normalized: '', error: undefined };
    return validateBarcodeByFormat(barcodeInput, format);
  }, [barcodeInput, format]);

  if (!isOpen || !item) return null;

  const handleGenerateEan13 = () => {
    if (isBarcodeLockedForUser) return;
    setErrorMsg(null);
    const code = generateUniqueStoqoEan13(restaurantId, existingBarcodesSet);
    setFormat('EAN13');
    setBarcodeInput(code);
  };

  const handleGenerateCode128 = () => {
    if (isBarcodeLockedForUser) return;
    setErrorMsg(null);
    const code = generateUniqueStoqoCode128(existingBarcodesSet);
    setFormat('CODE128');
    setBarcodeInput(code);
  };

  const handleGenerateQr = () => {
    if (isBarcodeLockedForUser) return;
    setErrorMsg(null);
    const code = generateStoqoQrPayload({
      itemId: item.id,
      internalItemCode: internalItemCode || item.internalItemCode,
    });
    setFormat('QR');
    setBarcodeInput(code);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!canRegister) {
      setErrorMsg('You do not have permission to manage barcodes.');
      return;
    }

    const cleanedCode = normalizeBarcodeValue(barcodeInput);
    if (!cleanedCode) {
      setErrorMsg('Enter, scan, or generate a barcode / QR code first.');
      return;
    }

    if (
      hasExistingBarcode &&
      cleanedCode.toUpperCase() !== (item.barcode || '').trim().toUpperCase() &&
      !canReplace
    ) {
      setErrorMsg(
        'Only Owner or Manager can edit or replace an already-assigned barcode.'
      );
      return;
    }

    const check = validateBarcodeByFormat(cleanedCode, format);
    if (!check.valid) {
      setErrorMsg(check.error || 'Invalid barcode format.');
      return;
    }

    if (conflictItem) {
      setErrorMsg(
        `Barcode "${cleanedCode}" is already assigned to "${conflictItem.name}". Choose a unique code.`
      );
      return;
    }

    if (validFactor <= 0) {
      setErrorMsg('Package conversion factor must be greater than 0.');
      return;
    }

    setSaving(true);
    try {
      const result = await assignItemBarcodeTransaction(restaurantId, {
        itemId: item.id,
        barcode: cleanedCode,
        format,
        internalItemCode: internalItemCode.trim() || undefined,
        packageUnitLabel: resolvedPackUnit,
        packageConversionFactor: validFactor,
        actorUid,
        actorName,
        actorRole: actorRole || undefined,
        actorPermissions,
      });

      onSaved({
        id: item.id,
        barcode: result.barcode,
        barcodeFormat: result.format,
        internalItemCode: result.internalItemCode,
        packageUnitLabel: result.packageUnitLabel,
        packageConversionFactor: result.packageConversionFactor,
      });
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save barcode.');
    } finally {
      setSaving(false);
    }
  };

  const previewConvertedExample = computeConvertedStockQuantity(1, validFactor || 1);

  return (
    <>
      <div
        id="manage-barcode-modal"
        className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-slate-950/65 backdrop-blur-xs p-0 sm:p-4"
        onClick={onClose}
      >
        <div
          className="w-full sm:max-w-2xl max-h-[94vh] bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl border border-stone-200 flex flex-col overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="px-4 sm:px-6 py-4 bg-[#0D2149] text-white flex items-start justify-between gap-3 shrink-0">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <ScanBarcode className="w-4 h-4 text-[#FF5A1F]" />
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-300">
                  Manage Barcode / QR Code
                </span>
              </div>
              <h3 className="text-base sm:text-lg font-bold text-white truncate mt-0.5">
                {item.name}
              </h3>
              <p className="text-xs text-slate-300 mt-0.5">
                Base Stock Unit: <strong>{item.unit}</strong> · Current Stock:{' '}
                <strong className="font-mono">{item.currentStock} {item.unit}</strong>
              </p>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close barcode manager"
              className="p-2 rounded-lg bg-white/10 hover:bg-white/20 text-white"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <form onSubmit={handleSave} className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5 text-xs">
            {errorMsg && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <span className="font-medium">{errorMsg}</span>
              </div>
            )}

            {isBarcodeLockedForUser && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2">
                <Lock className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-bold">Existing Barcode Locked</p>
                  <p className="text-[11px] mt-0.5">
                    This item already has an assigned barcode ({item.barcode}). Only an Owner or Manager can edit or replace it. You can still print labels or adjust package conversion settings.
                  </p>
                </div>
              </div>
            )}

            {/* Quick Action Generators & Camera Scan */}
            <div className="space-y-2">
              <span className="block text-[11px] font-bold uppercase tracking-wider text-[#0D2149]">
                Assign Barcode or QR Code
              </span>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <button
                  type="button"
                  disabled={isBarcodeLockedForUser || !canRegister}
                  onClick={() => {
                    unlockScannerAudio();
                    primeCameraStreamFromUserGesture(true);
                    setIsScannerOpen(true);
                  }}
                  className="min-h-[44px] px-3 py-2 rounded-xl border border-[#0D2149]/20 bg-[#0D2149]/5 hover:bg-[#0D2149]/10 text-[#0D2149] font-bold flex items-center justify-center gap-1.5 disabled:opacity-45"
                >
                  <Camera className="w-4 h-4 text-[#FF5A1F]" />
                  <span>Scan Package</span>
                </button>
                <button
                  type="button"
                  disabled={isBarcodeLockedForUser || !canRegister}
                  onClick={handleGenerateEan13}
                  className="min-h-[44px] px-3 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-800 font-bold flex items-center justify-center gap-1.5 disabled:opacity-45"
                >
                  <Sparkles className="w-4 h-4 text-[#FF5A1F]" />
                  <span>Auto EAN-13</span>
                </button>
                <button
                  type="button"
                  disabled={isBarcodeLockedForUser || !canRegister}
                  onClick={handleGenerateCode128}
                  className="min-h-[44px] px-3 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-800 font-bold flex items-center justify-center gap-1.5 disabled:opacity-45"
                >
                  <ScanBarcode className="w-4 h-4 text-[#0D2149]" />
                  <span>Auto Code 128</span>
                </button>
                <button
                  type="button"
                  disabled={isBarcodeLockedForUser || !canRegister}
                  onClick={handleGenerateQr}
                  className="min-h-[44px] px-3 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-800 font-bold flex items-center justify-center gap-1.5 disabled:opacity-45"
                >
                  <QrCode className="w-4 h-4 text-[#0D2149]" />
                  <span>Generate QR</span>
                </button>
              </div>
            </div>

            {/* Format + Manual Code + Internal Code */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
              <div className="sm:col-span-4">
                <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Barcode Format
                </label>
                <select
                  value={format}
                  disabled={isBarcodeLockedForUser || !canRegister}
                  onChange={(e) => setFormat(e.target.value as BarcodeFormat)}
                  className="w-full min-h-[40px] px-3 py-2 rounded-xl border border-stone-300 bg-white text-stone-900 font-semibold disabled:bg-stone-100"
                >
                  {ALL_BARCODE_FORMATS.map((fmt) => (
                    <option key={fmt} value={fmt}>
                      {BARCODE_FORMAT_LABELS[fmt]}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sm:col-span-5">
                <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Barcode / QR Value *
                </label>
                <input
                  type="text"
                  value={barcodeInput}
                  disabled={isBarcodeLockedForUser || !canRegister}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setBarcodeInput(nextVal);
                    setErrorMsg(null);
                  }}
                  placeholder="Enter or scan barcode number..."
                  className="w-full min-h-[40px] px-3 py-2 rounded-xl border border-stone-300 bg-white font-mono font-bold text-stone-900 disabled:bg-stone-100"
                />
              </div>

              <div className="sm:col-span-3">
                <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Internal Code
                </label>
                <input
                  type="text"
                  value={internalItemCode}
                  disabled={!canRegister}
                  onChange={(e) => setInternalItemCode(e.target.value)}
                  placeholder="STQ-XXX-0001"
                  className="w-full min-h-[40px] px-3 py-2 rounded-xl border border-stone-300 bg-white font-mono font-semibold text-stone-800"
                />
              </div>
            </div>

            {conflictItem && (
              <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                <span>
                  Duplicate conflict: Code <strong>{barcodeInput}</strong> is already linked to{' '}
                  <strong>{conflictItem.name}</strong>.
                </span>
              </div>
            )}

            {/* Live Visual Preview */}
            <div className="rounded-xl border border-stone-200 bg-stone-50/70 p-4 flex flex-col items-center justify-center gap-2">
              <div className="w-full flex items-center justify-between text-[11px] text-stone-500">
                <span className="font-bold uppercase tracking-wider">Live Label Preview</span>
                <span className="font-mono font-semibold text-[#0D2149]">
                  {BARCODE_FORMAT_LABELS[format]}
                </span>
              </div>
              <div className="bg-white rounded-xl border border-stone-200 px-5 py-3 shadow-2xs flex flex-col items-center max-w-full">
                <span className="text-xs font-bold text-stone-900 mb-1.5 text-center">
                  {item.name}
                </span>
                <BarcodeSvgPreview value={barcodeInput} format={format} height={52} qrSize={112} />
                <span className="text-[10px] text-stone-500 mt-1.5 font-mono">
                  {internalItemCode} ·{' '}
                  {formatPackConversionSummary({
                    packageUnitLabel: resolvedPackUnit,
                    conversionFactor: validFactor || 1,
                    baseUnit: item.unit,
                  })}
                </span>
              </div>
            </div>

            {/* Packaging & Unit Conversion */}
            <div className="p-4 rounded-xl border border-stone-200 bg-white space-y-3">
              <div>
                <h4 className="text-xs font-bold text-[#0D2149] uppercase tracking-wider">
                  Packaging &amp; Unit Conversion
                </h4>
                <p className="text-[11px] text-stone-500 mt-0.5">
                  Define what 1 scan of this barcode represents in your base inventory unit ({item.unit}).
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                <div className="sm:col-span-5">
                  <label className="block text-[11px] font-bold text-stone-700 mb-1">
                    Scanned Package Unit
                  </label>
                  <select
                    value={useCustomPackUnit ? '__custom__' : packageUnitLabel}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === '__custom__') {
                        setUseCustomPackUnit(true);
                      } else {
                        setUseCustomPackUnit(false);
                        setPackageUnitLabel(val);
                        const preset = BARCODE_PACKAGE_UNIT_PRESETS.find((p) => p.value === val);
                        if (preset && Number(conversionFactorInput) === 1) {
                          setConversionFactorInput(String(preset.defaultFactor));
                        }
                      }
                    }}
                    className="w-full min-h-[40px] px-3 py-2 rounded-xl border border-stone-300 bg-white text-stone-900 font-semibold"
                  >
                    {BARCODE_PACKAGE_UNIT_PRESETS.map((preset) => (
                      <option key={preset.value} value={preset.value}>
                        {preset.label}
                      </option>
                    ))}
                    <option value="__custom__">Custom unit...</option>
                  </select>
                </div>

                {useCustomPackUnit && (
                  <div className="sm:col-span-3">
                    <label className="block text-[11px] font-bold text-stone-700 mb-1">
                      Custom Unit Name
                    </label>
                    <input
                      type="text"
                      value={customPackUnit}
                      onChange={(e) => setCustomPackUnit(e.target.value)}
                      placeholder="e.g. Tin / Crate"
                      className="w-full min-h-[40px] px-3 py-2 rounded-xl border border-stone-300 bg-white text-stone-900 font-semibold"
                    />
                  </div>
                )}

                <div className={useCustomPackUnit ? 'sm:col-span-4' : 'sm:col-span-7'}>
                  <label className="block text-[11px] font-bold text-stone-700 mb-1">
                    1 {resolvedPackUnit} equals ({item.unit}) *
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min="0.001"
                      step="any"
                      value={conversionFactorInput}
                      onChange={(e) => setConversionFactorInput(e.target.value)}
                      className="w-full min-h-[40px] px-3 py-2 rounded-xl border border-stone-300 bg-white font-mono font-bold text-stone-900"
                    />
                    <span className="text-xs font-bold text-stone-600 shrink-0">{item.unit}</span>
                  </div>
                </div>
              </div>

              <div className="px-3 py-2 rounded-lg bg-[#0D2149]/[0.04] border border-[#0D2149]/10 text-[11px] text-[#0D2149] font-medium">
                Example: Scanning <strong>1 {resolvedPackUnit}</strong> will add or issue{' '}
                <strong className="font-mono">
                  {previewConvertedExample} {item.unit}
                </strong>{' '}
                in Current Stock.
              </div>
            </div>

            {/* Footer Actions */}
            <div className="pt-3 border-t border-stone-200 flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => {
                  const previewItem: Item = {
                    ...item,
                    barcode: barcodeInput.trim() || item.barcode,
                    barcodeFormat: format,
                    internalItemCode: internalItemCode.trim() || item.internalItemCode,
                    packageUnitLabel: resolvedPackUnit,
                    packageConversionFactor: validFactor || 1,
                  };
                  onOpenPrintLabel(previewItem);
                }}
                disabled={!barcodeInput.trim() && !item.barcode && !item.internalItemCode}
                className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-800 font-bold disabled:opacity-40"
              >
                <Printer className="w-4 h-4 text-[#0D2149]" />
                <span>Print / Download Label</span>
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2.5 rounded-xl border border-stone-300 text-stone-700 font-bold hover:bg-stone-50"
                >
                  Cancel
                </button>
                <button
                  id="save-item-barcode-btn"
                  type="submit"
                  disabled={
                    saving ||
                    !canRegister ||
                    !formatValidation.valid ||
                    Boolean(conflictItem) ||
                    (hasExistingBarcode &&
                      barcodeInput.trim().toUpperCase() !==
                        (item.barcode || '').trim().toUpperCase() &&
                      !canReplace)
                  }
                  className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-[#FF5A1F] hover:bg-[#e24c16] text-white font-bold shadow-xs disabled:opacity-50"
                >
                  {saving ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Save Barcode</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>

      <MobileBarcodeScannerModal
        isOpen={isScannerOpen}
        title={`Scan Barcode for ${item.name}`}
        subtitle="Scan the manufacturer barcode printed on the package"
        onClose={() => setIsScannerOpen(false)}
        onDetected={({ code, format: detectedFmt }) => {
          setBarcodeInput(code);
          setFormat(detectedFmt);
          setIsScannerOpen(false);
        }}
      />
    </>
  );
};
