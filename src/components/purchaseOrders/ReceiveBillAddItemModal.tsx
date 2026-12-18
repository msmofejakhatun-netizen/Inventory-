import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  PackageCheck,
  PackagePlus,
  Plus,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import type { Item, Vendor } from '../../types';
import {
  getAuthoritativeAvailableStock,
  getAuthoritativeAverageRate,
} from '../../services/calculations';
import {
  COMMON_INWARD_UNITS,
  findMatchingInventoryItemByName,
} from '../../utils/billRecords';
import {
  computePurchaseLineTaxDiscount,
  sanitizeHsnSac,
  type DiscountType,
  type GstSupplyType,
} from '../../utils/purchaseTaxDiscount';
import {
  validateNewVerificationItemInput,
  type VerificationLineRow,
} from '../../utils/billVerification';
import {
  ItemTaxDiscountControls,
  type ItemTaxDiscountControlValues,
} from './ItemTaxDiscountEditor';

interface ReceiveBillAddItemModalProps {
  isOpen: boolean;
  items: Item[];
  vendors: Vendor[];
  poVendorId?: string;
  poVendorName?: string;
  supplyType: GstSupplyType;
  currencySymbol?: string;
  existingActiveItemIds: Set<string>;
  removedPoItemIds: Set<string>;
  actorUid: string;
  actorName: string;
  onClose: () => void;
  onAddItem: (row: VerificationLineRow) => void;
}

type AddItemMode = 'EXISTING' | 'CUSTOM';

export const ReceiveBillAddItemModal: React.FC<ReceiveBillAddItemModalProps> = ({
  isOpen,
  items,
  vendors,
  poVendorId,
  poVendorName,
  supplyType,
  currencySymbol = '₹',
  existingActiveItemIds,
  removedPoItemIds,
  actorUid,
  actorName,
  onClose,
  onAddItem,
}) => {
  const [mode, setMode] = useState<AddItemMode>('EXISTING');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedExistingItem, setSelectedExistingItem] = useState<Item | null>(null);

  const [itemName, setItemName] = useState('');
  const [category, setCategory] = useState('General');
  const [unit, setUnit] = useState('Kg');
  const [useCustomUnit, setUseCustomUnit] = useState(false);
  const [quantity, setQuantity] = useState<string>('1');
  const [actualRate, setActualRate] = useState<string>('0');
  const [addedReason, setAddedReason] = useState('');
  const [createInventoryMaster, setCreateInventoryMaster] = useState(false);
  const [taxDisc, setTaxDisc] = useState<ItemTaxDiscountControlValues>({
    discountEnabled: false,
    discountType: 'PERCENT',
    discountValue: 0,
    gstEnabled: false,
    gstPercent: 0,
    hsnSac: '',
  });
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Reset form each time modal opens
  useEffect(() => {
    if (!isOpen) return;
    setMode('EXISTING');
    setSearchQuery('');
    setSelectedExistingItem(null);
    setItemName('');
    setCategory('General');
    setUnit('Kg');
    setUseCustomUnit(false);
    setQuantity('1');
    setActualRate('0');
    setAddedReason('');
    setCreateInventoryMaster(false);
    setTaxDisc({
      discountEnabled: false,
      discountType: 'PERCENT',
      discountValue: 0,
      gstEnabled: false,
      gstPercent: 0,
      hsnSac: '',
    });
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

  const vendorById = useMemo(() => {
    const map = new Map<string, Vendor>();
    vendors.forEach((v) => map.set(v.id, v));
    return map;
  }, [vendors]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items
      .filter((it) => it.status !== 'inactive')
      .filter((it) => {
        if (!q) return true;
        return (
          it.name.toLowerCase().includes(q) ||
          (it.category || '').toLowerCase().includes(q) ||
          (it.unit || '').toLowerCase().includes(q) ||
          (it.primaryVendorName || '').toLowerCase().includes(q) ||
          (it.barcode || '').toLowerCase().includes(q) ||
          (it.internalItemCode || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const aExact =
          q &&
          ((a.barcode || '').toLowerCase() === q ||
            (a.internalItemCode || '').toLowerCase() === q)
            ? 0
            : 1;
        const bExact =
          q &&
          ((b.barcode || '').toLowerCase() === q ||
            (b.internalItemCode || '').toLowerCase() === q)
            ? 0
            : 1;
        if (aExact !== bExact) return aExact - bExact;
        const aSame = poVendorId && a.primaryVendorId === poVendorId ? 0 : 1;
        const bSame = poVendorId && b.primaryVendorId === poVendorId ? 0 : 1;
        if (aSame !== bSame) return aSame - bSame;
        return a.name.localeCompare(b.name);
      });
  }, [items, searchQuery, poVendorId]);

  const matchingCustomInventoryItem = useMemo(() => {
    if (mode !== 'CUSTOM') return null;
    return findMatchingInventoryItemByName(itemName, items);
  }, [mode, itemName, items]);

  const handleSelectExistingItem = (it: Item) => {
    setErrorMsg(null);
    setMode('EXISTING');
    setSelectedExistingItem(it);
    setItemName(it.name);
    setCategory(it.category || 'General');
    const resolvedUnit = it.unit || 'Unit';
    setUnit(resolvedUnit);
    setUseCustomUnit(!COMMON_INWARD_UNITS.includes(resolvedUnit));
    const suggestedRate =
      Number(it.lastPurchaseRate) ||
      Number(it.currentItemRate) ||
      getAuthoritativeAverageRate(it) ||
      0;
    setActualRate(String(Number(suggestedRate.toFixed(2))));
    const itemGst = Number(it.taxPercent || 0);
    setTaxDisc((prev) => ({
      ...prev,
      gstEnabled: itemGst > 0,
      gstPercent: itemGst > 0 ? itemGst : 0,
    }));
  };

  const handleSwitchMode = (nextMode: AddItemMode) => {
    setMode(nextMode);
    setErrorMsg(null);
    if (nextMode === 'CUSTOM') {
      setSelectedExistingItem(null);
      if (!itemName.trim()) {
        setActualRate('0');
      }
      setCreateInventoryMaster(false);
    } else {
      setItemName(selectedExistingItem?.name || '');
    }
  };

  const parsedQty = Number(quantity) || 0;
  const parsedRate = Number(actualRate) || 0;

  const liveComputed = useMemo(
    () =>
      computePurchaseLineTaxDiscount({
        quantity: parsedQty,
        rate: parsedRate,
        supplyType,
        discountEnabled: taxDisc.discountEnabled,
        discountType: taxDisc.discountType,
        discountValue: taxDisc.discountValue,
        gstEnabled: taxDisc.gstEnabled,
        gstPercent: taxDisc.gstPercent,
        hsnSac: taxDisc.hsnSac,
      }),
    [parsedQty, parsedRate, supplyType, taxDisc]
  );

  if (!isOpen) return null;

  const handleConfirmAdd = () => {
    setErrorMsg(null);

    if (mode === 'EXISTING' && !selectedExistingItem) {
      setErrorMsg('Please select an inventory item from the list, or switch to Add New Custom Item.');
      return;
    }

    const effectiveName =
      mode === 'EXISTING' && selectedExistingItem
        ? selectedExistingItem.name
        : itemName.trim();
    const effectiveUnit =
      mode === 'EXISTING' && selectedExistingItem
        ? selectedExistingItem.unit || unit.trim() || 'Unit'
        : unit.trim();

    const validation = validateNewVerificationItemInput({
      itemName: effectiveName,
      unit: effectiveUnit,
      quantity: parsedQty,
      actualRate: parsedRate,
      discountEnabled: taxDisc.discountEnabled,
      discountType: taxDisc.discountType,
      discountValue: taxDisc.discountValue,
      gstEnabled: taxDisc.gstEnabled,
      gstPercent: taxDisc.gstPercent,
      hsnSac: taxDisc.hsnSac,
      supplyType,
    });

    if (!validation.valid) {
      setErrorMsg(validation.error || 'Please check item details.');
      return;
    }

    if (mode === 'CUSTOM' && matchingCustomInventoryItem) {
      setErrorMsg(
        `Inventory item "${matchingCustomInventoryItem.name}" already exists. Click "Use Existing Inventory Item" below to avoid duplicate inventory items.`
      );
      return;
    }

    const now = new Date().toISOString();
    const isCustom = mode === 'CUSTOM';
    const generatedId = isCustom
      ? `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      : selectedExistingItem!.id;
    const rowKey = `added_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const newRow: VerificationLineRow = {
      rowKey,
      itemId: generatedId,
      itemName: effectiveName,
      unit: effectiveUnit,
      category:
        mode === 'EXISTING'
          ? selectedExistingItem?.category || 'General'
          : category.trim() || 'General',
      orderedQty: 0,
      previouslyReceivedQty: 0,
      newlyReceivedQty: Number(parsedQty.toFixed(3)),
      estimatedRate: 0,
      actualRate: Number(parsedRate.toFixed(2)),
      poDiscountEnabled: false,
      poDiscountType: 'PERCENT' as DiscountType,
      poDiscountValue: 0,
      poGstEnabled: false,
      poGstPercent: 0,
      poHsnSac: '',
      discountEnabled: taxDisc.discountEnabled,
      discountType: taxDisc.discountType,
      discountValue: Number(taxDisc.discountValue || 0),
      gstEnabled: taxDisc.gstEnabled,
      gstPercent: Number(taxDisc.gstPercent || 0),
      hsnSac: sanitizeHsnSac(taxDisc.hsnSac),
      addedDuringBillVerification: true,
      isCustomItem: isCustom,
      createInventoryMaster: isCustom ? createInventoryMaster : false,
      addedReason: addedReason.trim() || 'Present in actual supplier invoice',
      addedByUid: actorUid,
      addedByName: actorName,
      addedAt: now,
    };

    onAddItem(newRow);
  };

  return (
    <div
      id="receive-bill-add-item-modal"
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-stone-950/60 backdrop-blur-xs p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-2xl max-h-[94vh] sm:max-h-[90vh] bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl border border-stone-200 flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="px-4 sm:px-6 py-4 border-b border-stone-200 bg-stone-50 flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-indigo-100 text-indigo-800 border border-indigo-200">
                <PackagePlus className="w-3.5 h-3.5" />
                Supplier Bill Verification
              </span>
              {poVendorName && (
                <span className="text-xs font-semibold text-stone-500">
                  Vendor: {poVendorName}
                </span>
              )}
            </div>
            <h3 className="text-base font-bold text-stone-900 mt-1">
              Add Item from Actual Supplier Invoice
            </h3>
            <p className="text-[11px] text-stone-500 mt-0.5">
              Add an item delivered &amp; billed by the supplier that was not on the original Purchase Order.
            </p>
          </div>

          <button
            id="receive-add-item-close-btn"
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-stone-400 hover:text-stone-700 hover:bg-stone-200/60 transition-colors"
            aria-label="Close Add Item modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4 text-xs">
          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span className="font-medium">{errorMsg}</span>
            </div>
          )}

          {/* Mode Switcher: Existing Inventory vs New Custom Item */}
          <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-stone-100 border border-stone-200">
            <button
              id="receive-add-mode-existing"
              type="button"
              onClick={() => handleSwitchMode('EXISTING')}
              className={`py-2 px-3 rounded-lg text-xs font-bold transition-colors flex items-center justify-center gap-1.5 ${
                mode === 'EXISTING'
                  ? 'bg-white text-stone-900 shadow-2xs border border-stone-200'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              <PackageCheck className="w-3.5 h-3.5 text-teal-600" />
              <span>Select Existing Inventory Item</span>
            </button>
            <button
              id="receive-add-mode-custom"
              type="button"
              onClick={() => handleSwitchMode('CUSTOM')}
              className={`py-2 px-3 rounded-lg text-xs font-bold transition-colors flex items-center justify-center gap-1.5 ${
                mode === 'CUSTOM'
                  ? 'bg-white text-stone-900 shadow-2xs border border-stone-200'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              <Sparkles className="w-3.5 h-3.5 text-indigo-600" />
              <span>Add New Custom Item</span>
            </button>
          </div>

          {/* Existing Inventory Selector */}
          {mode === 'EXISTING' && (
            <div className="space-y-2">
              <div className="relative">
                <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="receive-add-inventory-search"
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search inventory items by name, category, unit, or primary vendor..."
                  className="w-full pl-9 pr-3 py-2 text-xs border border-stone-300 rounded-xl bg-white focus:outline-none focus:border-teal-600"
                />
              </div>

              <div className="border border-stone-200 rounded-xl overflow-hidden">
                <div className="px-3 py-1.5 bg-stone-50 border-b border-stone-200 flex items-center justify-between text-[11px] font-bold text-stone-600">
                  <span>Inventory Catalog ({filteredItems.length})</span>
                  {poVendorName && <span>{poVendorName} items shown first</span>}
                </div>
                <div className="max-h-44 overflow-y-auto divide-y divide-stone-100">
                  {filteredItems.length === 0 ? (
                    <div className="p-4 text-center text-stone-500 text-xs space-y-2">
                      <p>No matching inventory items found.</p>
                      <button
                        type="button"
                        onClick={() => handleSwitchMode('CUSTOM')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-50 text-indigo-700 font-bold border border-indigo-200 hover:bg-indigo-100"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        Add &quot;{searchQuery || 'New Custom Item'}&quot; as Custom Item
                      </button>
                    </div>
                  ) : (
                    filteredItems.map((it) => {
                      const isSelected = selectedExistingItem?.id === it.id;
                      const stock = getAuthoritativeAvailableStock(it);
                      const rate =
                        Number(it.lastPurchaseRate) ||
                        Number(it.currentItemRate) ||
                        getAuthoritativeAverageRate(it) ||
                        0;
                      const primaryVendorName =
                        (it.primaryVendorId && vendorById.get(it.primaryVendorId)?.name) ||
                        it.primaryVendorName ||
                        'Unassigned';
                      const alreadyActive = existingActiveItemIds.has(it.id);
                      const wasRemoved = removedPoItemIds.has(it.id);

                      return (
                        <button
                          key={it.id}
                          type="button"
                          onClick={() => handleSelectExistingItem(it)}
                          className={`w-full px-3 py-2.5 text-left transition-colors flex items-center justify-between gap-2 ${
                            isSelected ? 'bg-teal-50/90' : 'hover:bg-stone-50'
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-bold text-stone-900 truncate">{it.name}</span>
                              {alreadyActive && (
                                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-stone-200 text-stone-700">
                                  Already on bill
                                </span>
                              )}
                              {wasRemoved && (
                                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200">
                                  Removed from PO (can restore)
                                </span>
                              )}
                              {it.barcode && (
                                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-stone-100 text-stone-600 border border-stone-200">
                                  {it.barcode}
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-stone-500 mt-0.5 flex flex-wrap items-center gap-2 font-mono">
                              <span>
                                Stock: <strong className="text-stone-700">{stock} {it.unit}</strong>
                              </span>
                              <span>•</span>
                              <span>
                                Rate: <strong className="text-stone-700">{currencySymbol}{rate.toFixed(2)}/{it.unit}</strong>
                              </span>
                              <span>•</span>
                              <span className="font-sans">
                                Vendor: <strong className="text-stone-700">{primaryVendorName}</strong>
                              </span>
                            </div>
                          </div>
                          <div
                            className={`w-5 h-5 rounded-full border flex items-center justify-center shrink-0 ${
                              isSelected
                                ? 'bg-teal-600 border-teal-600 text-white'
                                : 'border-stone-300 bg-white'
                            }`}
                          >
                            {isSelected && <Check className="w-3 h-3" />}
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Custom Item Fields & Inventory Master Rule */}
          {mode === 'CUSTOM' && (
            <div className="p-3.5 rounded-xl border border-indigo-200 bg-indigo-50/40 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                <div className="sm:col-span-8">
                  <label
                    htmlFor="receive-add-custom-name"
                    className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1"
                  >
                    New Custom Item Name *
                  </label>
                  <input
                    id="receive-add-custom-name"
                    type="text"
                    value={itemName}
                    onChange={(e) => {
                      setItemName(e.target.value);
                      setErrorMsg(null);
                    }}
                    placeholder="e.g., Truffle Oil 250ml or Extra Takeaway Boxes"
                    className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg bg-white focus:outline-none focus:border-indigo-600"
                  />
                </div>
                <div className="sm:col-span-4">
                  <label
                    htmlFor="receive-add-custom-category"
                    className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1"
                  >
                    Category
                  </label>
                  <input
                    id="receive-add-custom-category"
                    type="text"
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    placeholder="General"
                    className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg bg-white focus:outline-none focus:border-indigo-600"
                  />
                </div>
              </div>

              {matchingCustomInventoryItem && (
                <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-300 text-amber-950 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                    <span className="text-[11px]">
                      <strong>&quot;{matchingCustomInventoryItem.name}&quot;</strong> already exists in your inventory ({matchingCustomInventoryItem.unit}). Use the existing item instead of creating a duplicate.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleSelectExistingItem(matchingCustomInventoryItem)}
                    className="px-2.5 py-1 rounded-md bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-bold shrink-0"
                  >
                    Use Existing Inventory Item
                  </button>
                </div>
              )}

              {/* Explicit Confirmation Gate for Creating Inventory Master */}
              <label className="flex items-start gap-2.5 p-2.5 rounded-lg bg-white border border-indigo-200 cursor-pointer select-none">
                <input
                  id="receive-add-confirm-inventory-master"
                  type="checkbox"
                  checked={createInventoryMaster}
                  onChange={(e) => setCreateInventoryMaster(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-indigo-300 text-indigo-600 focus:ring-indigo-500"
                />
                <div className="text-[11px] space-y-0.5">
                  <span className="font-bold text-stone-900 block">
                    Confirm: Create new Inventory Master item &amp; post received stock upon bill confirmation
                  </span>
                  <span className="text-stone-500 block">
                    {createInventoryMaster
                      ? 'New inventory master will be created with initial stock ONLY after you confirm the full supplier bill.'
                      : 'Unchecked: Recorded on this supplier bill only (Bill Record Only — does not create a new inventory item or post stock).'}
                  </span>
                </div>
              </label>
            </div>
          )}

          {/* Invoice Line Details: Qty, Unit, Actual Rate, Reason, Tax & Discount */}
          {(mode === 'CUSTOM' || selectedExistingItem) && (
            <div className="space-y-3 p-3.5 rounded-xl border border-stone-200 bg-stone-50/60">
              {mode === 'EXISTING' && selectedExistingItem && (
                <div className="flex items-center justify-between gap-2 pb-2 border-b border-stone-200">
                  <div>
                    <span className="text-[10px] font-bold uppercase text-teal-700 block">
                      Selected Existing Inventory Item
                    </span>
                    <span className="text-sm font-bold text-stone-900">
                      {selectedExistingItem.name}
                    </span>
                  </div>
                  <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                    Posts to Inventory Stock
                  </span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                <div className="sm:col-span-4">
                  <label
                    htmlFor="receive-add-qty"
                    className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1"
                  >
                    Quantity Received *
                  </label>
                  <input
                    id="receive-add-qty"
                    type="number"
                    min="0.001"
                    step="any"
                    value={quantity}
                    onChange={(e) => {
                      setQuantity(e.target.value);
                      setErrorMsg(null);
                    }}
                    className="w-full px-3 py-2 text-xs font-mono font-bold text-right border border-stone-300 rounded-lg bg-white focus:outline-none focus:border-teal-600"
                  />
                </div>

                <div className="sm:col-span-4">
                  <label
                    htmlFor="receive-add-unit"
                    className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1"
                  >
                    Unit *
                  </label>
                  {mode === 'EXISTING' && selectedExistingItem ? (
                    <input
                      id="receive-add-unit"
                      type="text"
                      value={unit}
                      disabled
                      className="w-full px-3 py-2 text-xs border border-stone-200 rounded-lg bg-stone-100 text-stone-700 font-semibold"
                    />
                  ) : useCustomUnit ? (
                    <div className="flex gap-1">
                      <input
                        id="receive-add-unit"
                        type="text"
                        value={unit}
                        onChange={(e) => setUnit(e.target.value)}
                        placeholder="Unit"
                        className="w-full px-2.5 py-2 text-xs border border-stone-300 rounded-lg bg-white focus:outline-none focus:border-indigo-600"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setUseCustomUnit(false);
                          setUnit('Kg');
                        }}
                        className="px-2 py-1 text-[10px] font-bold text-stone-600 border border-stone-300 rounded-lg bg-white hover:bg-stone-100"
                      >
                        List
                      </button>
                    </div>
                  ) : (
                    <select
                      id="receive-add-unit"
                      value={COMMON_INWARD_UNITS.includes(unit) ? unit : '__custom__'}
                      onChange={(e) => {
                        if (e.target.value === '__custom__') {
                          setUseCustomUnit(true);
                          setUnit('');
                        } else {
                          setUnit(e.target.value);
                        }
                      }}
                      className="w-full px-2.5 py-2 text-xs border border-stone-300 rounded-lg bg-white focus:outline-none focus:border-indigo-600"
                    >
                      {COMMON_INWARD_UNITS.map((u) => (
                        <option key={u} value={u}>
                          {u}
                        </option>
                      ))}
                      <option value="__custom__">Other unit...</option>
                    </select>
                  )}
                </div>

                <div className="sm:col-span-4">
                  <label
                    htmlFor="receive-add-rate"
                    className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1"
                  >
                    Actual Purchase Rate ({currencySymbol}) *
                  </label>
                  <input
                    id="receive-add-rate"
                    type="number"
                    min="0"
                    step="any"
                    value={actualRate}
                    onChange={(e) => {
                      setActualRate(e.target.value);
                      setErrorMsg(null);
                    }}
                    className="w-full px-3 py-2 text-xs font-mono font-bold text-right border border-stone-300 rounded-lg bg-white focus:outline-none focus:border-teal-600"
                  />
                </div>
              </div>

              <ItemTaxDiscountControls
                idPrefix="receive-add-item-tax"
                currencySymbol={currencySymbol}
                supplyType={supplyType}
                values={taxDisc}
                computed={liveComputed}
                onChange={(patch) => setTaxDisc((prev) => ({ ...prev, ...patch }))}
              />

              <div>
                <label
                  htmlFor="receive-add-reason"
                  className="block text-[11px] font-semibold text-stone-600 mb-1"
                >
                  Addition Reason / Note (Optional — saved to Bill Verification Audit History)
                </label>
                <input
                  id="receive-add-reason"
                  type="text"
                  maxLength={200}
                  value={addedReason}
                  onChange={(e) => setAddedReason(e.target.value)}
                  placeholder="e.g. Present in actual supplier invoice (missing from original PO)"
                  className="w-full px-3 py-1.5 text-xs border border-stone-300 rounded-lg bg-white focus:outline-none focus:border-stone-500"
                />
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 sm:px-6 py-3.5 border-t border-stone-200 bg-stone-50 flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-mono text-stone-700">
            {(mode === 'CUSTOM' || selectedExistingItem) && (
              <>
                Final Item Amount:{' '}
                <strong className="text-stone-950 text-sm">
                  {currencySymbol}
                  {liveComputed.finalAmount.toFixed(2)}
                </strong>
              </>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-200/60 rounded-lg"
            >
              Cancel
            </button>
            <button
              id="receive-add-item-confirm-btn"
              type="button"
              onClick={handleConfirmAdd}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold bg-indigo-600 hover:bg-indigo-700 text-white shadow-2xs transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              Add to Supplier Bill Verification
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
