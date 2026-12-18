import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Download,
  FileCode2,
  FileText,
  Loader2,
  Printer,
  Search,
  Tag,
  X,
} from 'lucide-react';
import type { Item } from '../../types';
import {
  BARCODE_FORMAT_LABELS,
  detectBarcodeFormat,
  formatPackConversionSummary,
} from '../../utils/barcodeUtils';
import { BarcodeSvgPreview } from './BarcodeSvgPreview';
import {
  downloadBarcodeLabelsPdf,
  LABEL_PRESETS,
  LabelPresetId,
  renderBarcodeGraphicSvgString,
  renderCompleteLabelPngDataUrl,
} from './barcodeLabelRenderer';

interface BarcodeLabelPrintModalProps {
  isOpen: boolean;
  items: Item[];
  initialSelectedIds?: string[];
  restaurantName: string;
  currencySymbol: string;
  onClose: () => void;
}

export const BarcodeLabelPrintModal: React.FC<BarcodeLabelPrintModalProps> = ({
  isOpen,
  items,
  initialSelectedIds,
  restaurantName,
  currencySymbol,
  onClose,
}) => {
  const barcodedOrPrintableItems = useMemo(
    () => items.filter((it) => it.status !== 'inactive'),
    [items]
  );

  const [presetId, setPresetId] = useState<LabelPresetId>('THERMAL_50x25');
  const [includePrice, setIncludePrice] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [copiesByItemId, setCopiesByItemId] = useState<Record<string, number>>({});
  const [exporting, setExporting] = useState<null | 'PDF' | 'PNG' | 'SVG'>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const initial: Record<string, number> = {};
    if (initialSelectedIds && initialSelectedIds.length > 0) {
      initialSelectedIds.forEach((id) => {
        initial[id] = 1;
      });
    } else {
      barcodedOrPrintableItems
        .filter((it) => Boolean(it.barcode || it.internalItemCode))
        .slice(0, 12)
        .forEach((it) => {
          initial[it.id] = 1;
        });
    }
    setCopiesByItemId(initial);
    setSearchQuery('');
    setErrorMsg(null);
  }, [isOpen, initialSelectedIds, barcodedOrPrintableItems]);

  const preset = useMemo(
    () => LABEL_PRESETS.find((p) => p.id === presetId) || LABEL_PRESETS[0],
    [presetId]
  );

  const filteredCatalog = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return barcodedOrPrintableItems.filter((it) => {
      if (!q) return true;
      return (
        it.name.toLowerCase().includes(q) ||
        (it.barcode || '').toLowerCase().includes(q) ||
        (it.internalItemCode || '').toLowerCase().includes(q) ||
        (it.category || '').toLowerCase().includes(q)
      );
    });
  }, [barcodedOrPrintableItems, searchQuery]);

  const selectedEntries = useMemo(() => {
    return barcodedOrPrintableItems
      .filter((it) => (copiesByItemId[it.id] || 0) > 0)
      .map((it) => ({
        item: it,
        copies: copiesByItemId[it.id] || 1,
        restaurantName,
        currencySymbol,
        includePrice,
      }));
  }, [barcodedOrPrintableItems, copiesByItemId, restaurantName, currencySymbol, includePrice]);

  const totalLabelsCount = useMemo(
    () => selectedEntries.reduce((sum, e) => sum + e.copies, 0),
    [selectedEntries]
  );

  if (!isOpen) return null;

  const toggleItemSelection = (itemId: string) => {
    setCopiesByItemId((prev) => {
      const next = { ...prev };
      if (next[itemId]) {
        delete next[itemId];
      } else {
        next[itemId] = 1;
      }
      return next;
    });
  };

  const setCopies = (itemId: string, val: number) => {
    setCopiesByItemId((prev) => ({
      ...prev,
      [itemId]: Math.max(1, Math.min(200, Math.floor(val || 1))),
    }));
  };

  const handleDownloadPdf = async () => {
    if (selectedEntries.length === 0) return;
    setErrorMsg(null);
    setExporting('PDF');
    try {
      await downloadBarcodeLabelsPdf({
        labels: selectedEntries,
        preset,
        includePrice,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to generate label PDF.');
    } finally {
      setExporting(null);
    }
  };

  const handleDownloadPng = async () => {
    const first = selectedEntries[0]?.item;
    if (!first) return;
    setErrorMsg(null);
    setExporting('PNG');
    try {
      const pngDataUrl = await renderCompleteLabelPngDataUrl({
        item: first,
        restaurantName,
        currencySymbol,
        includePrice,
        widthMm: preset.widthMm,
        heightMm: preset.heightMm,
      });
      const link = document.createElement('a');
      link.href = pngDataUrl;
      link.download = `${first.name.replace(/[^a-z0-9]/gi, '_').toLowerCase()}_label.png`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to export PNG label.');
    } finally {
      setExporting(null);
    }
  };

  const handleDownloadSvg = async () => {
    const first = selectedEntries[0]?.item;
    if (!first) return;
    setErrorMsg(null);
    setExporting('SVG');
    try {
      const code = (first.barcode || first.internalItemCode || first.id).trim();
      const format = first.barcodeFormat || detectBarcodeFormat(code);
      const svgText = await renderBarcodeGraphicSvgString(code, format);
      const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${first.name.replace(/[^a-z0-9]/gi, '_').toLowerCase()}_barcode.svg`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to export SVG barcode.');
    } finally {
      setExporting(null);
    }
  };

  const handlePrintSheet = () => {
    if (selectedEntries.length === 0) return;
    document.body.classList.add('stoqo-printing-labels');
    setTimeout(() => {
      window.print();
      setTimeout(() => {
        document.body.classList.remove('stoqo-printing-labels');
      }, 300);
    }, 80);
  };

  const expandedPreviewLabels = selectedEntries.flatMap((entry) =>
    Array.from({ length: Math.min(entry.copies, 48) }, (_, idx) => ({
      key: `${entry.item.id}_${idx}`,
      item: entry.item,
    }))
  );

  const printPortal =
    typeof document !== 'undefined' && selectedEntries.length > 0
      ? createPortal(
          <div id="stoqo-barcode-print-sheet" className="hidden print:block bg-white p-4">
            <div
              className={`grid gap-2 ${
                preset.isA4Sheet ? 'grid-cols-3' : 'grid-cols-2'
              }`}
            >
              {selectedEntries.flatMap((entry) =>
                Array.from({ length: entry.copies }, (_, idx) => {
                  const code = (entry.item.barcode || entry.item.internalItemCode || entry.item.id).trim();
                  const fmt = entry.item.barcodeFormat || detectBarcodeFormat(code);
                  return (
                    <div
                      key={`${entry.item.id}_p_${idx}`}
                      className="border border-stone-300 rounded p-2 flex flex-col items-center justify-between text-center break-inside-avoid bg-white"
                      style={{
                        minHeight: `${Math.max(24, preset.heightMm)}mm`,
                      }}
                    >
                      <div className="w-full flex items-center justify-between text-[8px] font-bold text-stone-600 uppercase">
                        <span className="truncate">{restaurantName}</span>
                        {entry.item.internalItemCode && (
                          <span className="font-mono">{entry.item.internalItemCode}</span>
                        )}
                      </div>
                      <div className="text-[10px] font-extrabold text-stone-950 truncate w-full my-0.5">
                        {entry.item.name}
                      </div>
                      <BarcodeSvgPreview
                        value={code}
                        format={fmt}
                        height={36}
                        width={1.3}
                        qrSize={64}
                      />
                      <div className="w-full flex items-center justify-between text-[8px] text-stone-700 mt-0.5 font-mono">
                        <span>
                          {formatPackConversionSummary({
                            packageUnitLabel: entry.item.packageUnitLabel,
                            conversionFactor: entry.item.packageConversionFactor,
                            baseUnit: entry.item.unit,
                          })}
                        </span>
                        {includePrice && Number(entry.item.currentItemRate || entry.item.averageStockRate || 0) > 0 && (
                          <span className="font-bold">
                            {currencySymbol}
                            {Number(entry.item.currentItemRate || entry.item.averageStockRate).toFixed(2)}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <>
      <div
        id="barcode-label-print-modal"
        className="fixed inset-0 z-[75] flex items-end sm:items-center justify-center bg-slate-950/70 backdrop-blur-xs p-0 sm:p-4 no-print"
        onClick={onClose}
      >
        <div
          className="w-full sm:max-w-4xl max-h-[94vh] bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl border border-stone-200 flex flex-col overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="px-4 sm:px-6 py-4 bg-[#0D2149] text-white flex items-start justify-between gap-3 shrink-0">
            <div>
              <div className="flex items-center gap-2">
                <Tag className="w-4 h-4 text-[#FF5A1F]" />
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-300">
                  Barcode &amp; QR Label Studio
                </span>
              </div>
              <h3 className="text-base sm:text-lg font-bold mt-0.5">
                Print &amp; Download Barcode Labels
              </h3>
              <p className="text-xs text-slate-300 mt-0.5">
                Supports thermal sticker sizes and multi-label A4 sheets.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close print studio"
              className="p-2 rounded-lg bg-white/10 hover:bg-white/20 text-white"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 sm:p-6 grid grid-cols-1 lg:grid-cols-12 gap-5 text-xs">
            {/* Left: Item & Label Size Selector */}
            <div className="lg:col-span-5 space-y-4">
              {errorMsg && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 font-medium">
                  {errorMsg}
                </div>
              )}

              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-[#0D2149] mb-1.5">
                  Label / Paper Size
                </label>
                <select
                  value={presetId}
                  onChange={(e) => setPresetId(e.target.value as LabelPresetId)}
                  className="w-full min-h-[40px] px-3 py-2 rounded-xl border border-stone-300 bg-white font-semibold text-stone-900"
                >
                  {LABEL_PRESETS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-stone-500 mt-1">{preset.description}</p>
              </div>

              <label className="flex items-center gap-2 cursor-pointer select-none px-3 py-2 rounded-xl bg-stone-50 border border-stone-200">
                <input
                  type="checkbox"
                  checked={includePrice}
                  onChange={(e) => setIncludePrice(e.target.checked)}
                  className="h-4 w-4 rounded border-stone-300 text-[#FF5A1F]"
                />
                <span className="font-semibold text-stone-800">
                  Include Item Rate on Label ({currencySymbol})
                </span>
              </label>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[#0D2149]">
                    Select Items &amp; Copies ({selectedEntries.length})
                  </span>
                  {selectedEntries.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setCopiesByItemId({})}
                      className="text-[11px] font-bold text-rose-600 hover:underline"
                    >
                      Clear selection
                    </button>
                  )}
                </div>
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Filter items or barcodes..."
                    className="w-full pl-8 pr-3 py-2 rounded-xl border border-stone-300 bg-white text-xs"
                  />
                </div>
                <div className="border border-stone-200 rounded-xl max-h-64 overflow-y-auto divide-y divide-stone-100">
                  {filteredCatalog.map((it) => {
                    const copies = copiesByItemId[it.id] || 0;
                    const isChecked = copies > 0;
                    const code = it.barcode || it.internalItemCode;
                    return (
                      <div
                        key={it.id}
                        className={`px-3 py-2.5 flex items-center justify-between gap-2 ${
                          isChecked ? 'bg-[#0D2149]/[0.04]' : 'hover:bg-stone-50'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => toggleItemSelection(it.id)}
                          className="flex items-center gap-2.5 text-left min-w-0 flex-1"
                        >
                          <div
                            className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 ${
                              isChecked
                                ? 'bg-[#FF5A1F] border-[#FF5A1F] text-white'
                                : 'border-stone-300 bg-white'
                            }`}
                          >
                            {isChecked && <Check className="w-3 h-3" />}
                          </div>
                          <div className="min-w-0">
                            <p className="font-bold text-stone-900 truncate">{it.name}</p>
                            <p className="text-[10px] font-mono text-stone-500 truncate">
                              {code
                                ? `${code} (${
                                    BARCODE_FORMAT_LABELS[
                                      it.barcodeFormat || detectBarcodeFormat(code)
                                    ]
                                  })`
                                : `Auto internal code · ${it.unit}`}
                            </p>
                          </div>
                        </button>
                        {isChecked && (
                          <div className="flex items-center gap-1 shrink-0">
                            <span className="text-[10px] text-stone-500">Qty</span>
                            <input
                              type="number"
                              min={1}
                              max={200}
                              value={copies}
                              onChange={(e) => setCopies(it.id, Number(e.target.value))}
                              className="w-14 px-2 py-1 text-center font-mono font-bold border border-stone-300 rounded-lg bg-white"
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Right: Live Label Preview Grid */}
            <div className="lg:col-span-7 flex flex-col">
              <div className="flex items-center justify-between mb-2">
                <span className="text-[11px] font-bold uppercase tracking-wider text-[#0D2149]">
                  Label Sheet Preview ({totalLabelsCount} label{totalLabelsCount === 1 ? '' : 's'})
                </span>
                <span className="text-[11px] text-stone-500 font-mono">
                  {preset.widthMm} × {preset.heightMm} mm
                </span>
              </div>

              <div className="flex-1 rounded-xl border border-stone-200 bg-stone-100 p-4 overflow-y-auto max-h-[420px]">
                {selectedEntries.length === 0 ? (
                  <div className="h-full min-h-[220px] flex flex-col items-center justify-center text-stone-400 text-center">
                    <Tag className="w-8 h-8 mb-2 opacity-40" />
                    <p className="font-semibold text-stone-600">No items selected</p>
                    <p className="text-[11px]">
                      Select one or more inventory items on the left to preview &amp; print labels.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {expandedPreviewLabels.map(({ key, item: it }) => {
                      const code = (it.barcode || it.internalItemCode || it.id).trim();
                      const fmt = it.barcodeFormat || detectBarcodeFormat(code);
                      return (
                        <div
                          key={key}
                          className="bg-white rounded-xl border border-stone-300 p-3 shadow-2xs flex flex-col items-center text-center justify-between"
                        >
                          <div className="w-full flex items-center justify-between text-[10px] font-bold text-stone-500 uppercase">
                            <span className="truncate">{restaurantName}</span>
                            {it.internalItemCode && (
                              <span className="font-mono text-[#0D2149]">
                                {it.internalItemCode}
                              </span>
                            )}
                          </div>
                          <p className="text-xs font-extrabold text-stone-950 truncate w-full my-1">
                            {it.name}
                          </p>
                          <BarcodeSvgPreview
                            value={code}
                            format={fmt}
                            height={40}
                            width={1.4}
                            qrSize={82}
                          />
                          <div className="w-full flex items-center justify-between text-[10px] text-stone-600 mt-1.5 pt-1 border-t border-stone-100 font-mono">
                            <span>
                              {formatPackConversionSummary({
                                packageUnitLabel: it.packageUnitLabel,
                                conversionFactor: it.packageConversionFactor,
                                baseUnit: it.unit,
                              })}
                            </span>
                            {includePrice && Number(it.currentItemRate || it.averageStockRate || 0) > 0 && (
                              <span className="font-bold text-stone-900">
                                {currencySymbol}
                                {Number(it.currentItemRate || it.averageStockRate).toFixed(2)}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Footer Download & Print Buttons */}
          <div className="px-4 sm:px-6 py-3.5 bg-stone-50 border-t border-stone-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
            <span className="text-xs text-stone-500">
              {selectedEntries.length > 0
                ? `${totalLabelsCount} label${totalLabelsCount === 1 ? '' : 's'} ready`
                : 'Select items to enable download & print'}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={selectedEntries.length === 0 || exporting !== null}
                onClick={handleDownloadPng}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-100 text-stone-800 text-xs font-bold disabled:opacity-40"
              >
                {exporting === 'PNG' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                <span>PNG Label</span>
              </button>

              <button
                type="button"
                disabled={selectedEntries.length === 0 || exporting !== null}
                onClick={handleDownloadSvg}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-100 text-stone-800 text-xs font-bold disabled:opacity-40"
              >
                {exporting === 'SVG' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <FileCode2 className="w-3.5 h-3.5" />
                )}
                <span>SVG</span>
              </button>

              <button
                type="button"
                disabled={selectedEntries.length === 0 || exporting !== null}
                onClick={handleDownloadPdf}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#0D2149] hover:bg-[#153168] text-white text-xs font-bold disabled:opacity-40"
              >
                {exporting === 'PDF' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <FileText className="w-3.5 h-3.5 text-[#FF5A1F]" />
                )}
                <span>Download Print PDF</span>
              </button>

              <button
                type="button"
                disabled={selectedEntries.length === 0}
                onClick={handlePrintSheet}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#FF5A1F] hover:bg-[#e24c16] text-white text-xs font-bold disabled:opacity-40"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {printPortal}
    </>
  );
};
