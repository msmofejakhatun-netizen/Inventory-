import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Link2,
  Loader2,
  PackagePlus,
  QrCode,
  ScanBarcode,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  BarcodeFormat,
  CustomPermissionsMap,
  Department,
  Item,
  UserRole,
  Vendor,
} from '../../types';
import {
  assignItemBarcodeTransaction,
  createBarcodeInventoryItemTransaction,
} from '../../services/restaurantService';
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
import { canReplaceExistingBarcode } from '../../utils/rbac';
import { BarcodeSvgPreview } from './BarcodeSvgPreview';

export interface InwardBarcodeNewItemPayload {
  name: string;
  category: string;
  unit: string;
  departmentId?: string;
  departmentName?: string;
  primaryVendorId?: string;
  primaryVendorName?: string;
  barcode: string;
  barcodeFormat: BarcodeFormat;
  internalItemCode: string;
  packageUnitLabel: string;
  packageConversionFactor: number;
  scannedPacks: number;
  convertedQuantity: number;
  unitRate: number;
  minimumStock: number;
}

interface RegisterBarcodeItemModalProps {
  isOpen: boolean;
  initialBarcode: string;
  initialFormat?: BarcodeFormat;
  items: Item[];
  departments: Department[];
  vendors: Vendor[];
  restaurantId: string;
  currencySymbol: string;
  actorUid: string;
  actorName: string;
  actorRole: UserRole | null;
  actorPermissions?: CustomPermissionsMap | null;
  /**
   * CREATE_DIRECT: immediately saves new item + opening stock into Current Stock in Firestore.
   * INWARD_CALLBACK: returns item metadata directly to Purchase Inward draft (or links existing item directly).
   */
  mode?: 'CREATE_DIRECT' | 'INWARD_CALLBACK';
  onClose: () => void;
  onItemCreated?: (item: Item, openingStockAdded: number) => void;
  onInwardDraftReady?: (payload: InwardBarcodeNewItemPayload) => void;
  onLinkedExistingItem?: (item: Item) => void;
}

const BASE_UNIT_OPTIONS = [
  'Kg',
  'g',
  'Ltr',
  'ml',
  'Pcs',
  'Packet',
  'Box',
  'Bottle',
  'Carton',
  'Dozen',
  'Can',
  'Tray',
];

export const RegisterBarcodeItemModal: React.FC<RegisterBarcodeItemModalProps> = ({
  isOpen,
  initialBarcode,
  initialFormat,
  items,
  departments,
  vendors,
  restaurantId,
  currencySymbol,
  actorUid,
  actorName,
  actorRole,
  actorPermissions,
  mode = 'CREATE_DIRECT',
  onClose,
  onItemCreated,
  onInwardDraftReady,
  onLinkedExistingItem,
}) => {
  const [activeTab, setActiveTab] = useState<'CREATE' | 'LINK'>('CREATE');

  // Create form state
  const [barcode, setBarcode] = useState('');
  const [format, setFormat] = useState<BarcodeFormat>('CODE128');
  const [name, setName] = useState('');
  const [category, setCategory] = useState('Dry Store');
  const [unit, setUnit] = useState('Pcs');
  const [customUnit, setCustomUnit] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [primaryVendorId, setPrimaryVendorId] = useState('');
  const [packageUnitLabel, setPackageUnitLabel] = useState('packet');
  const [conversionFactorStr, setConversionFactorStr] = useState('1');
  const [scannedPacksStr, setScannedPacksStr] = useState('1');
  const [unitRateStr, setUnitRateStr] = useState('0');
  const [minStockStr, setMinStockStr] = useState('5');

  // Link existing item state
  const [linkSearch, setLinkSearch] = useState('');
  const [selectedExistingId, setSelectedExistingId] = useState('');
  const [linkPackageUnit, setLinkPackageUnit] = useState('packet');
  const [linkConversionStr, setLinkConversionStr] = useState('1');

  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const canReplace = canReplaceExistingBarcode(actorRole, actorPermissions);

  const existingCategories = useMemo(() => {
    const base = new Set([
      'Vegetables',
      'Meat & Seafood',
      'Dairy',
      'Dry Store',
      'Spices',
      'Beverages',
      'Packaging',
      'Cleaning',
      'General',
    ]);
    items.forEach((it) => {
      if (it.category) base.add(it.category);
    });
    return Array.from(base).sort();
  }, [items]);

  useEffect(() => {
    if (!isOpen) return;
    const norm = normalizeBarcodeValue(initialBarcode || '');
    const fmt = initialFormat || (norm ? detectBarcodeFormat(norm) : 'EAN13');
    setBarcode(norm);
    setFormat(fmt);
    setName('');
    setCategory(existingCategories[0] || 'General');
    setUnit('Pcs');
    setCustomUnit('');
    setDepartmentId(departments[0]?.id || '');
    setPrimaryVendorId(vendors[0]?.id || '');
    setPackageUnitLabel('packet');
    setConversionFactorStr('1');
    setScannedPacksStr('1');
    setUnitRateStr('0');
    setMinStockStr('5');
    setLinkSearch('');
    setSelectedExistingId('');
    setLinkPackageUnit('packet');
    setLinkConversionStr('1');
    setActiveTab('CREATE');
    setErrorMsg(null);
  }, [isOpen, initialBarcode, initialFormat, departments, vendors, existingCategories]);

  const effectiveUnit = unit === '__CUSTOM__' ? customUnit.trim() || 'Pcs' : unit;
  const conversionFactor = Math.max(0, Number(conversionFactorStr) || 0);
  const scannedPacks = Math.max(0, Number(scannedPacksStr) || 0);
  const convertedQty = computeConvertedStockQuantity(scannedPacks, conversionFactor || 1);

  const conflictItem = useMemo(
    () => findBarcodeConflictItem(items, barcode),
    [items, barcode]
  );

  const validation = useMemo(() => {
    if (!barcode.trim()) return { valid: false, error: 'Enter or scan a barcode value.' };
    return validateBarcodeByFormat(barcode, format);
  }, [barcode, format]);

  const linkCandidates = useMemo(() => {
    const q = linkSearch.trim().toLowerCase();
    return items
      .filter((it) => it.status !== 'inactive')
      .filter((it) => {
        if (!q) return true;
        return (
          it.name.toLowerCase().includes(q) ||
          (it.category || '').toLowerCase().includes(q) ||
          (it.internalItemCode || '').toLowerCase().includes(q) ||
          (it.barcode || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        // Items without a barcode first so unassigned items are easy to pick
        const aHas = a.barcode ? 1 : 0;
        const bHas = b.barcode ? 1 : 0;
        if (aHas !== bHas) return aHas - bHas;
        return a.name.localeCompare(b.name);
      });
  }, [items, linkSearch]);

  const selectedExistingItem = useMemo(
    () => items.find((it) => it.id === selectedExistingId) || null,
    [items, selectedExistingId]
  );

  if (!isOpen) return null;

  const existingCodes = collectExistingBarcodes(items);

  const handleGenerate = (fmt: 'EAN13' | 'CODE128' | 'QR') => {
    setErrorMsg(null);
    if (fmt === 'EAN13') {
      setFormat('EAN13');
      setBarcode(generateUniqueStoqoEan13(restaurantId, existingCodes));
    } else if (fmt === 'CODE128') {
      setFormat('CODE128');
      setBarcode(generateUniqueStoqoCode128(existingCodes));
    } else {
      const tempCode = generateInternalItemCode(name || 'ITEM');
      setFormat('QR');
      setBarcode(generateStoqoQrPayload({ itemId: tempCode, internalItemCode: tempCode }));
    }
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!name.trim()) {
      setErrorMsg('Please enter the item name.');
      return;
    }
    if (!validation.valid) {
      setErrorMsg(validation.error || 'Please enter a valid barcode.');
      return;
    }
    if (conflictItem) {
      setErrorMsg(
        `Duplicate Barcode: "${barcode}" is already assigned to "${conflictItem.name}".`
      );
      return;
    }
    if (!Number.isFinite(conversionFactor) || conversionFactor <= 0) {
      setErrorMsg('Conversion factor must be greater than 0.');
      return;
    }

    const dept = departments.find((d) => d.id === departmentId);
    const vendor = vendors.find((v) => v.id === primaryVendorId);
    const internalCode = generateInternalItemCode(name);

    if (mode === 'INWARD_CALLBACK' && onInwardDraftReady) {
      onInwardDraftReady({
        name: name.trim(),
        category,
        unit: effectiveUnit,
        departmentId: dept?.id || '',
        departmentName: dept?.name || '',
        primaryVendorId: vendor?.id || '',
        primaryVendorName: vendor?.name || '',
        barcode: normalizeBarcodeValue(barcode),
        barcodeFormat: format,
        internalItemCode: internalCode,
        packageUnitLabel: packageUnitLabel.trim() || effectiveUnit,
        packageConversionFactor: conversionFactor,
        scannedPacks: Math.max(1, scannedPacks || 1),
        convertedQuantity: computeConvertedStockQuantity(
          Math.max(1, scannedPacks || 1),
          conversionFactor
        ),
        unitRate: Math.max(0, Number(unitRateStr) || 0),
        minimumStock: Math.max(0, Number(minStockStr) || 0),
      });
      onClose();
      return;
    }

    setSubmitting(true);
    try {
      const res = await createBarcodeInventoryItemTransaction(restaurantId, {
        name: name.trim(),
        category,
        unit: effectiveUnit,
        departmentId: dept?.id || '',
        departmentName: dept?.name || '',
        primaryVendorId: vendor?.id || '',
        primaryVendorName: vendor?.name || '',
        barcode: normalizeBarcodeValue(barcode),
        barcodeFormat: format,
        internalItemCode: internalCode,
        packageUnitLabel: packageUnitLabel.trim() || effectiveUnit,
        packageConversionFactor: conversionFactor,
        scannedOpeningPacks: scannedPacks,
        unitRate: Math.max(0, Number(unitRateStr) || 0),
        minimumStock: Math.max(0, Number(minStockStr) || 0),
        actorUid,
        actorName,
        actorRole: actorRole || undefined,
        actorPermissions,
      });

      onItemCreated?.(res.item, res.openingStockAdded);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to register barcoded item.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLinkSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (!selectedExistingItem) {
      setErrorMsg('Select an existing inventory item to link.');
      return;
    }
    if (!validation.valid) {
      setErrorMsg(validation.error || 'Please enter a valid barcode.');
      return;
    }
    if (selectedExistingItem.barcode && !canReplace) {
      setErrorMsg(
        `"${selectedExistingItem.name}" already has barcode "${selectedExistingItem.barcode}". Only Owner or Manager can replace an assigned barcode.`
      );
      return;
    }
    if (conflictItem && conflictItem.id !== selectedExistingItem.id) {
      setErrorMsg(
        `Duplicate Barcode: "${barcode}" is already assigned to "${conflictItem.name}".`
      );
      return;
    }

    const linkConv = Number(linkConversionStr);
    if (!Number.isFinite(linkConv) || linkConv <= 0) {
      setErrorMsg('Conversion factor must be greater than 0.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await assignItemBarcodeTransaction(restaurantId, {
        itemId: selectedExistingItem.id,
        barcode: normalizeBarcodeValue(barcode),
        format,
        packageUnitLabel: linkPackageUnit.trim() || selectedExistingItem.unit,
        packageConversionFactor: linkConv,
        actorUid,
        actorName,
        actorRole: actorRole || undefined,
        actorPermissions,
      });

      onLinkedExistingItem?.({
        ...selectedExistingItem,
        barcode: res.barcode,
        barcodeFormat: res.format,
        internalItemCode: res.internalItemCode,
        packageUnitLabel: res.packageUnitLabel,
        packageConversionFactor: res.packageConversionFactor,
      });
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to link barcode to item.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[85] bg-slate-950/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div className="bg-white w-full sm:max-w-2xl sm:rounded-2xl rounded-t-2xl shadow-2xl border border-stone-200 overflow-hidden flex flex-col max-h-[94vh]">
        {/* Header */}
        <div className="px-4 sm:px-6 py-4 bg-[#0D2149] text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-[#FF5A1F] flex items-center justify-center shrink-0">
              <ScanBarcode className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <h3 className="text-base sm:text-lg font-bold leading-tight">
                Register Unknown Barcode
              </h3>
              <p className="text-xs text-slate-300 truncate">
                {barcode
                  ? `Scanned code: ${barcode}`
                  : 'Create a new inventory item or link this barcode to an existing item'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-300 hover:text-white hover:bg-white/10"
            aria-label="Close register barcode modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Mode Tabs */}
        <div className="px-4 sm:px-6 pt-3 bg-stone-50 border-b border-stone-200 flex gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              setActiveTab('CREATE');
              setErrorMsg(null);
            }}
            className={`px-4 py-2 text-xs sm:text-sm font-bold rounded-t-xl border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'CREATE'
                ? 'bg-white text-[#0D2149] border-[#FF5A1F]'
                : 'text-stone-500 border-transparent hover:text-stone-800'
            }`}
          >
            <PackagePlus className="w-4 h-4" />
            <span>Create New Item</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveTab('LINK');
              setErrorMsg(null);
            }}
            className={`px-4 py-2 text-xs sm:text-sm font-bold rounded-t-xl border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'LINK'
                ? 'bg-white text-[#0D2149] border-[#FF5A1F]'
                : 'text-stone-500 border-transparent hover:text-stone-800'
            }`}
          >
            <Link2 className="w-4 h-4" />
            <span>Link to Existing Item</span>
          </button>
        </div>

        <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-4">
          {errorMsg && (
            <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-800 text-xs sm:text-sm font-semibold flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {conflictItem && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs font-semibold flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>
                Code <strong>{barcode}</strong> is already linked to{' '}
                <strong>{conflictItem.name}</strong>. Use another barcode or switch to the existing
                item.
              </span>
            </div>
          )}

          {/* Barcode & Format Card */}
          <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-bold uppercase tracking-wider text-stone-600">
                Barcode Details
              </span>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => handleGenerate('EAN13')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-stone-200 hover:bg-stone-100 text-[11px] font-bold text-stone-700"
                >
                  <Sparkles className="w-3 h-3 text-[#FF5A1F]" />
                  <span>Auto EAN-13</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleGenerate('CODE128')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-stone-200 hover:bg-stone-100 text-[11px] font-bold text-stone-700"
                >
                  <Sparkles className="w-3 h-3 text-indigo-600" />
                  <span>Auto Code 128</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleGenerate('QR')}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-stone-200 hover:bg-stone-100 text-[11px] font-bold text-stone-700"
                >
                  <QrCode className="w-3 h-3 text-emerald-600" />
                  <span>QR Code</span>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div className="sm:col-span-2">
                <label className="block text-[11px] font-bold text-stone-600 mb-1">
                  Barcode / QR Value *
                </label>
                <input
                  type="text"
                  value={barcode}
                  onChange={(e) => setBarcode(e.target.value)}
                  placeholder="Scan or enter barcode value..."
                  className="w-full px-3 py-2 rounded-lg border border-stone-300 bg-white font-mono text-sm focus:ring-2 focus:ring-[#FF5A1F]/30 focus:border-[#FF5A1F] outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-stone-600 mb-1">
                  Format *
                </label>
                <select
                  value={format}
                  onChange={(e) => setFormat(e.target.value as BarcodeFormat)}
                  className="w-full px-3 py-2 rounded-lg border border-stone-300 bg-white text-sm font-semibold focus:ring-2 focus:ring-[#FF5A1F]/30 outline-none"
                >
                  {ALL_BARCODE_FORMATS.map((f) => (
                    <option key={f} value={f}>
                      {BARCODE_FORMAT_LABELS[f]}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {barcode.trim() && validation.valid && (
              <div className="pt-1 flex items-center justify-center bg-white rounded-lg border border-stone-200 p-2">
                <BarcodeSvgPreview
                  value={normalizeBarcodeValue(barcode)}
                  format={format}
                  height={44}
                  qrSize={64}
                />
              </div>
            )}
          </div>

          {activeTab === 'CREATE' ? (
            <form id="register-barcode-create-form" onSubmit={handleCreateSubmit} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-bold text-stone-700 mb-1">
                    Item Name *
                  </label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Amul Fresh Cream 1L / Coca-Cola 300ml Can"
                    className="w-full px-3 py-2.5 rounded-xl border border-stone-300 text-sm font-semibold focus:ring-2 focus:ring-[#FF5A1F]/30 focus:border-[#FF5A1F] outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-stone-700 mb-1">Category *</label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl border border-stone-300 bg-white text-sm font-semibold outline-none"
                  >
                    {existingCategories.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-stone-700 mb-1">
                    Stock Keeping Unit (Base Unit) *
                  </label>
                  <select
                    value={unit}
                    onChange={(e) => setUnit(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl border border-stone-300 bg-white text-sm font-semibold outline-none"
                  >
                    {BASE_UNIT_OPTIONS.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                    <option value="__CUSTOM__">Custom Unit...</option>
                  </select>
                  {unit === '__CUSTOM__' && (
                    <input
                      type="text"
                      value={customUnit}
                      onChange={(e) => setCustomUnit(e.target.value)}
                      placeholder="Enter custom unit (e.g. Tray)"
                      className="mt-1.5 w-full px-3 py-2 rounded-lg border border-stone-300 text-sm"
                    />
                  )}
                </div>

                <div>
                  <label className="block text-xs font-bold text-stone-700 mb-1">
                    Primary Department
                  </label>
                  <select
                    value={departmentId}
                    onChange={(e) => setDepartmentId(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl border border-stone-300 bg-white text-sm outline-none"
                  >
                    <option value="">All / Unassigned</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-stone-700 mb-1">
                    Primary Vendor
                  </label>
                  <select
                    value={primaryVendorId}
                    onChange={(e) => setPrimaryVendorId(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl border border-stone-300 bg-white text-sm outline-none"
                  >
                    <option value="">Select vendor (optional)</option>
                    {vendors.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Packaging & Unit Conversion */}
              <div className="p-3.5 rounded-xl bg-indigo-50/70 border border-indigo-200 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-indigo-950 uppercase tracking-wider">
                    Packaging &amp; Unit Conversion
                  </span>
                  <span className="text-[11px] font-bold text-indigo-700">
                    {formatPackConversionSummary({
                      packageUnitLabel: packageUnitLabel || effectiveUnit,
                      conversionFactor: conversionFactor || 1,
                      baseUnit: effectiveUnit,
                    })}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-bold text-indigo-900 mb-1">
                      Scanned Package Unit
                    </label>
                    <input
                      type="text"
                      list="stoqo-pack-unit-presets"
                      value={packageUnitLabel}
                      onChange={(e) => setPackageUnitLabel(e.target.value)}
                      placeholder="packet, box, carton, bottle..."
                      className="w-full px-3 py-2 rounded-lg border border-indigo-200 bg-white text-sm font-semibold"
                    />
                    <datalist id="stoqo-pack-unit-presets">
                      {BARCODE_PACKAGE_UNIT_PRESETS.map((p) => (
                        <option key={p.value} value={p.value} />
                      ))}
                    </datalist>
                  </div>

                  <div>
                    <label className="block text-[11px] font-bold text-indigo-900 mb-1">
                      1 {packageUnitLabel || 'pack'} = ? {effectiveUnit}
                    </label>
                    <input
                      type="number"
                      min="0.001"
                      step="any"
                      value={conversionFactorStr}
                      onChange={(e) => setConversionFactorStr(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg border border-indigo-200 bg-white text-sm font-bold"
                    />
                  </div>
                </div>
              </div>

              {/* Opening / Received Stock & Pricing */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-bold text-stone-700 mb-1">
                    {mode === 'INWARD_CALLBACK' ? 'Received Packs' : 'Opening Stock (Packs)'}
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={scannedPacksStr}
                    onChange={(e) => setScannedPacksStr(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm font-bold"
                  />
                  <p className="mt-1 text-[11px] font-semibold text-emerald-700">
                    = {convertedQty} {effectiveUnit} total
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-bold text-stone-700 mb-1">
                    Rate / {effectiveUnit} ({currencySymbol})
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={unitRateStr}
                    onChange={(e) => setUnitRateStr(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm font-bold"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-stone-700 mb-1">
                    Min Stock Alert ({effectiveUnit})
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={minStockStr}
                    onChange={(e) => setMinStockStr(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm font-bold"
                  />
                </div>
              </div>
            </form>
          ) : (
            <form id="register-barcode-link-form" onSubmit={handleLinkSubmit} className="space-y-3">
              <div className="relative">
                <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={linkSearch}
                  onChange={(e) => setLinkSearch(e.target.value)}
                  placeholder="Search existing inventory items..."
                  className="w-full pl-9 pr-3 py-2.5 rounded-xl border border-stone-300 text-sm"
                />
              </div>

              <div className="max-h-56 overflow-y-auto border border-stone-200 rounded-xl divide-y divide-stone-100">
                {linkCandidates.length === 0 ? (
                  <div className="p-4 text-center text-xs text-stone-500">
                    No matching active inventory items found.
                  </div>
                ) : (
                  linkCandidates.map((it) => {
                    const isSelected = it.id === selectedExistingId;
                    const hasExistingCode = Boolean(it.barcode);
                    return (
                      <button
                        key={it.id}
                        type="button"
                        onClick={() => {
                          setSelectedExistingId(it.id);
                          setLinkPackageUnit(it.packageUnitLabel || it.unit || 'packet');
                          setLinkConversionStr(String(it.packageConversionFactor || 1));
                        }}
                        className={`w-full text-left px-3 py-2.5 flex items-center justify-between gap-2 transition-colors ${
                          isSelected ? 'bg-orange-50' : 'bg-white hover:bg-stone-50'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-bold text-stone-900 truncate">{it.name}</div>
                          <div className="text-[11px] text-stone-500 flex flex-wrap gap-2">
                            <span>{it.category}</span>
                            <span>
                              Stock: {it.currentStock} {it.unit}
                            </span>
                            {hasExistingCode && (
                              <span className="font-mono text-amber-700 font-semibold">
                                Current code: {it.barcode}
                              </span>
                            )}
                          </div>
                        </div>
                        {isSelected && <CheckCircle2 className="w-5 h-5 text-[#FF5A1F] shrink-0" />}
                      </button>
                    );
                  })
                )}
              </div>

              {selectedExistingItem && (
                <div className="p-3 rounded-xl bg-indigo-50/70 border border-indigo-200 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-bold text-indigo-900 mb-1">
                      Package Unit
                    </label>
                    <input
                      type="text"
                      list="stoqo-pack-unit-presets"
                      value={linkPackageUnit}
                      onChange={(e) => setLinkPackageUnit(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg border border-indigo-200 bg-white text-sm font-semibold"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-indigo-900 mb-1">
                      1 {linkPackageUnit || 'pack'} = ? {selectedExistingItem.unit}
                    </label>
                    <input
                      type="number"
                      min="0.001"
                      step="any"
                      value={linkConversionStr}
                      onChange={(e) => setLinkConversionStr(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg border border-indigo-200 bg-white text-sm font-bold"
                    />
                  </div>
                </div>
              )}
            </form>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 sm:px-6 py-3.5 bg-stone-50 border-t border-stone-200 flex items-center justify-end gap-2 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-100 text-stone-700 text-sm font-bold"
          >
            Cancel
          </button>
          {activeTab === 'CREATE' ? (
            <button
              type="submit"
              form="register-barcode-create-form"
              disabled={submitting || !validation.valid || Boolean(conflictItem)}
              className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-[#FF5A1F] hover:bg-[#e24c16] text-white text-sm font-bold disabled:opacity-40"
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <ArrowRight className="w-4 h-4" />
              )}
              <span>
                {mode === 'INWARD_CALLBACK'
                  ? 'Add New Item to Inward Bill'
                  : 'Save Item & Register Barcode'}
              </span>
            </button>
          ) : (
            <button
              type="submit"
              form="register-barcode-link-form"
              disabled={submitting || !selectedExistingItem || !validation.valid}
              className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-[#0D2149] hover:bg-[#16346e] text-white text-sm font-bold disabled:opacity-40"
            >
              {submitting ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Link2 className="w-4 h-4" />
              )}
              <span>Link Barcode to Selected Item</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
