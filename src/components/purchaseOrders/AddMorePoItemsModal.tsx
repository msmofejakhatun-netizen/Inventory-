import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Loader2,
  PackagePlus,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { Item, PurchaseOrder, Vendor } from '../../types';
import { getAuthoritativeAvailableStock, getAuthoritativeAverageRate } from '../../services/calculations';
import { addItemsToPurchaseOrderApi } from '../../services/procurementService';
import { createPurchaseOrder } from '../../services/restaurantService';
import {
  computePurchaseLineTaxDiscount,
  type DiscountType,
  type GstSupplyType,
} from '../../utils/purchaseTaxDiscount';
import {
  ItemTaxDiscountControls,
  type ItemTaxDiscountControlValues,
} from './ItemTaxDiscountEditor';

interface AddMorePoItemsModalProps {
  restaurantId: string;
  po: PurchaseOrder;
  items: Item[];
  vendors: Vendor[];
  userUid: string;
  userName: string;
  onClose: () => void;
  onSuccess: (result: {
    addedToCurrentPoCount: number;
    createdSeparatePoNumbers: string[];
    poWasSentOrPartial: boolean;
  }) => void;
}

interface SelectedCatalogItem {
  item: Item;
  orderedQty: number;
  estimatedRate: number;
  discountEnabled: boolean;
  discountType: DiscountType;
  discountValue: number;
  gstEnabled: boolean;
  gstPercent: number;
  hsnSac: string;
}

interface CustomDraftItem {
  tempId: string;
  itemName: string;
  unit: string;
  orderedQty: number;
  estimatedRate: number;
  discountEnabled: boolean;
  discountType: DiscountType;
  discountValue: number;
  gstEnabled: boolean;
  gstPercent: number;
  hsnSac: string;
}

export const AddMorePoItemsModal: React.FC<AddMorePoItemsModalProps> = ({
  restaurantId,
  po,
  items,
  vendors,
  userUid,
  userName,
  onClose,
  onSuccess,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedMap, setSelectedMap] = useState<Record<string, SelectedCatalogItem>>({});
  const [customItems, setCustomItems] = useState<CustomDraftItem[]>([]);
  const [showCustomForm, setShowCustomForm] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customUnit, setCustomUnit] = useState('Kg');
  const [customQty, setCustomQty] = useState('');
  const [customRate, setCustomRate] = useState('');
  const [customTaxDisc, setCustomTaxDisc] = useState<ItemTaxDiscountControlValues>({
    discountEnabled: false,
    discountType: 'PERCENT',
    discountValue: 0,
    gstEnabled: false,
    gstPercent: 0,
    hsnSac: '',
  });

  const [createSeparatePosForDifferentVendors, setCreateSeparatePosForDifferentVendors] = useState(true);
  const [confirmPartialAddition, setConfirmPartialAddition] = useState(false);
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const poSupplyType: GstSupplyType =
    po.supplyType === 'INTER_STATE' ? 'INTER_STATE' : 'INTRA_STATE';

  const vendorById = useMemo(() => {
    const map = new Map<string, Vendor>();
    vendors.forEach((v) => map.set(v.id, v));
    return map;
  }, [vendors]);

  const existingPoItemIds = useMemo(() => {
    return new Set((po.items || []).map((it) => it.itemId));
  }, [po.items]);

  const activeItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return items
      .filter((it) => it.status !== 'inactive')
      .filter((it) => {
        if (!q) return true;
        return (
          it.name.toLowerCase().includes(q) ||
          (it.category || '').toLowerCase().includes(q) ||
          (it.primaryVendorName || '').toLowerCase().includes(q) ||
          (it.unit || '').toLowerCase().includes(q) ||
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
        // Show same-vendor items first for fast selection
        const aSame = a.primaryVendorId === po.vendorId ? 0 : 1;
        const bSame = b.primaryVendorId === po.vendorId ? 0 : 1;
        if (aSame !== bSame) return aSame - bSame;
        return a.name.localeCompare(b.name);
      });
  }, [items, searchQuery, po.vendorId]);

  const toggleSelectItem = (item: Item) => {
    setErrorMsg(null);
    setSelectedMap((prev) => {
      if (prev[item.id]) {
        const next = { ...prev };
        delete next[item.id];
        return next;
      }
      const defaultRate =
        Number(item.lastPurchaseRate) ||
        Number(item.currentItemRate) ||
        getAuthoritativeAverageRate(item) ||
        0;
      return {
        ...prev,
        [item.id]: {
          item,
          orderedQty: 1,
          estimatedRate: Number(defaultRate.toFixed(2)),
          discountEnabled: false,
          discountType: 'PERCENT',
          discountValue: 0,
          gstEnabled: false,
          gstPercent: 0,
          hsnSac: '',
        },
      };
    });
  };

  const updateSelectedQty = (itemId: string, rawVal: string) => {
    const qty = parseFloat(rawVal);
    setSelectedMap((prev) => {
      const entry = prev[itemId];
      if (!entry) return prev;
      return {
        ...prev,
        [itemId]: {
          ...entry,
          orderedQty: Number.isFinite(qty) && qty >= 0 ? qty : 0,
        },
      };
    });
  };

  const updateSelectedRate = (itemId: string, rawVal: string) => {
    const rate = parseFloat(rawVal);
    setSelectedMap((prev) => {
      const entry = prev[itemId];
      if (!entry) return prev;
      return {
        ...prev,
        [itemId]: {
          ...entry,
          estimatedRate: Number.isFinite(rate) && rate >= 0 ? rate : 0,
        },
      };
    });
  };

  const updateSelectedTaxDiscount = (
    itemId: string,
    patch: Partial<ItemTaxDiscountControlValues>
  ) => {
    setSelectedMap((prev) => {
      const entry = prev[itemId];
      if (!entry) return prev;
      return {
        ...prev,
        [itemId]: {
          ...entry,
          ...patch,
        },
      };
    });
  };

  const handleAddCustomRow = () => {
    setErrorMsg(null);
    const name = customName.trim();
    const unit = customUnit.trim() || 'Unit';
    const qty = parseFloat(customQty);
    const rate = customRate.trim() === '' ? 0 : parseFloat(customRate);

    if (!name) {
      setErrorMsg('Enter a custom item name.');
      return;
    }
    if (!Number.isFinite(qty) || qty <= 0) {
      setErrorMsg('Custom item quantity must be greater than 0.');
      return;
    }
    if (!Number.isFinite(rate) || rate < 0) {
      setErrorMsg('Custom item estimated rate cannot be negative.');
      return;
    }

    setCustomItems((prev) => [
      ...prev,
      {
        tempId: `custom_${Date.now()}_${prev.length + 1}`,
        itemName: name,
        unit,
        orderedQty: Number(qty.toFixed(2)),
        estimatedRate: Number(rate.toFixed(2)),
        discountEnabled: customTaxDisc.discountEnabled,
        discountType: customTaxDisc.discountType,
        discountValue: customTaxDisc.discountValue,
        gstEnabled: customTaxDisc.gstEnabled,
        gstPercent: customTaxDisc.gstPercent,
        hsnSac: customTaxDisc.hsnSac,
      },
    ]);
    setCustomName('');
    setCustomQty('');
    setCustomRate('');
    setCustomTaxDisc({
      discountEnabled: false,
      discountType: 'PERCENT',
      discountValue: 0,
      gstEnabled: false,
      gstPercent: 0,
      hsnSac: '',
    });
    setShowCustomForm(false);
  };

  // Partition selected catalog items by vendor boundary
  const { sameVendorCatalogItems, differentVendorGroups } = useMemo(() => {
    const same: SelectedCatalogItem[] = [];
    const diffMap = new Map<
      string,
      { vendorId: string; vendorName: string; vendorPhone: string; entries: SelectedCatalogItem[] }
    >();

    (Object.values(selectedMap) as SelectedCatalogItem[]).forEach((entry) => {
      const primaryVendorId = (entry.item.primaryVendorId || '').trim();
      if (!primaryVendorId || primaryVendorId === po.vendorId) {
        same.push(entry);
      } else {
        const vendor = vendorById.get(primaryVendorId);
        const vendorName = vendor?.name || entry.item.primaryVendorName || 'Other Vendor';
        const vendorPhone = vendor?.phone || vendor?.mobile || '';
        const group = diffMap.get(primaryVendorId) || {
          vendorId: primaryVendorId,
          vendorName,
          vendorPhone,
          entries: [],
        };
        group.entries.push(entry);
        diffMap.set(primaryVendorId, group);
      }
    });

    return {
      sameVendorCatalogItems: same,
      differentVendorGroups: Array.from(diffMap.values()),
    };
  }, [selectedMap, po.vendorId, vendorById]);

  const currentPoItemsCount = sameVendorCatalogItems.length + customItems.length;
  const currentPoAddedEstimate = useMemo(() => {
    const catalogSum = sameVendorCatalogItems.reduce(
      (sum, entry) =>
        sum +
        computePurchaseLineTaxDiscount({
          quantity: entry.orderedQty,
          rate: entry.estimatedRate,
          supplyType: poSupplyType,
          discountEnabled: entry.discountEnabled,
          discountType: entry.discountType,
          discountValue: entry.discountValue,
          gstEnabled: entry.gstEnabled,
          gstPercent: entry.gstPercent,
          hsnSac: entry.hsnSac,
        }).finalAmount,
      0
    );
    const customSum = customItems.reduce(
      (sum, entry) =>
        sum +
        computePurchaseLineTaxDiscount({
          quantity: entry.orderedQty,
          rate: entry.estimatedRate,
          supplyType: poSupplyType,
          discountEnabled: entry.discountEnabled,
          discountType: entry.discountType,
          discountValue: entry.discountValue,
          gstEnabled: entry.gstEnabled,
          gstPercent: entry.gstPercent,
          hsnSac: entry.hsnSac,
        }).finalAmount,
      0
    );
    return Number((catalogSum + customSum).toFixed(2));
  }, [sameVendorCatalogItems, customItems, poSupplyType]);

  const differentVendorItemsCount = useMemo(
    () => differentVendorGroups.reduce((sum, g) => sum + g.entries.length, 0),
    [differentVendorGroups]
  );

  const isPartiallyReceived = po.status === 'PARTIALLY_RECEIVED';

  const handleSubmit = async () => {
    setErrorMsg(null);

    const invalidQty = [
      ...sameVendorCatalogItems.map((e) => ({ name: e.item.name, qty: e.orderedQty })),
      ...(createSeparatePosForDifferentVendors
        ? differentVendorGroups.flatMap((g) =>
            g.entries.map((e) => ({ name: e.item.name, qty: e.orderedQty }))
          )
        : []),
      ...customItems.map((c) => ({ name: c.itemName, qty: c.orderedQty })),
    ].find((row) => !Number.isFinite(row.qty) || row.qty <= 0);

    if (invalidQty) {
      setErrorMsg(`Quantity for "${invalidQty.name}" must be greater than 0.`);
      return;
    }

    if (
      currentPoItemsCount === 0 &&
      (!createSeparatePosForDifferentVendors || differentVendorGroups.length === 0)
    ) {
      setErrorMsg(
        differentVendorGroups.length > 0
          ? 'Selected items belong to another vendor. Enable "Create separate PO" or select items for this vendor.'
          : 'Select at least one item or add a custom item first.'
      );
      return;
    }

    if (isPartiallyReceived && currentPoItemsCount > 0 && !confirmPartialAddition) {
      setErrorMsg('Please confirm adding items to this partially received PO before saving.');
      return;
    }

    setSubmitting(true);
    try {
      let addedToCurrentPoCount = 0;
      const createdSeparatePoNumbers: string[] = [];

      // 1. Add same-vendor + custom items to the EXISTING PO via server-authoritative API
      if (currentPoItemsCount > 0) {
        const itemsPayload = [
          ...sameVendorCatalogItems.map((entry) => ({
            itemId: entry.item.id,
            itemName: entry.item.name,
            unit: entry.item.unit,
            orderedQty: entry.orderedQty,
            estimatedRate: entry.estimatedRate,
            primaryVendorId: entry.item.primaryVendorId || po.vendorId,
            category: entry.item.category,
            isCustomItem: false,
            discountEnabled: entry.discountEnabled,
            discountType: entry.discountType,
            discountValue: entry.discountValue,
            gstEnabled: entry.gstEnabled,
            gstPercent: entry.gstPercent,
            hsnSac: entry.hsnSac,
          })),
          ...customItems.map((c) => ({
            itemName: c.itemName,
            unit: c.unit,
            orderedQty: c.orderedQty,
            estimatedRate: c.estimatedRate,
            isCustomItem: true,
            discountEnabled: c.discountEnabled,
            discountType: c.discountType,
            discountValue: c.discountValue,
            gstEnabled: c.gstEnabled,
            gstPercent: c.gstPercent,
            hsnSac: c.hsnSac,
          })),
        ];

        await addItemsToPurchaseOrderApi({
          restaurantId,
          poId: po.id,
          confirmPartialPoAddition: isPartiallyReceived ? confirmPartialAddition : undefined,
          note: note.trim() || undefined,
          items: itemsPayload,
        });
        addedToCurrentPoCount = itemsPayload.length;
      }

      // 2. Create separate PO(s) for different-vendor items if requested (never mixes vendors)
      if (createSeparatePosForDifferentVendors && differentVendorGroups.length > 0) {
        for (let gIdx = 0; gIdx < differentVendorGroups.length; gIdx++) {
          const group = differentVendorGroups[gIdx];
          const sepPoNumber = `PO-${String((Date.now() + gIdx * 13) % 1000000).padStart(6, '0')}`;
          const newPoItems = group.entries.map((entry) => {
            const line = computePurchaseLineTaxDiscount({
              quantity: entry.orderedQty,
              rate: entry.estimatedRate,
              supplyType: poSupplyType,
              discountEnabled: entry.discountEnabled,
              discountType: entry.discountType,
              discountValue: entry.discountValue,
              gstEnabled: entry.gstEnabled,
              gstPercent: entry.gstPercent,
              hsnSac: entry.hsnSac,
            });
            return {
              itemId: entry.item.id,
              itemName: entry.item.name,
              unit: entry.item.unit,
              orderedQty: entry.orderedQty,
              recommendedQuantity: entry.orderedQty,
              estimatedRate: entry.estimatedRate,
              estimatedAmount: line.finalAmount,
              discountEnabled: entry.discountEnabled,
              discountType: entry.discountType,
              discountValue: entry.discountValue,
              gstEnabled: entry.gstEnabled,
              gstPercent: entry.gstPercent,
              hsnSac: entry.hsnSac,
            };
          });
          await createPurchaseOrder(restaurantId, {
            poNumber: sepPoNumber,
            vendorId: group.vendorId,
            vendorName: group.vendorName,
            vendorPhone: group.vendorPhone,
            items: newPoItems,
            supplyType: poSupplyType,
            roundOffMode: po.roundOffMode || 'AUTO',
            actorUid: userUid,
            actorName: userName,
          });
          createdSeparatePoNumbers.push(`${sepPoNumber} (${group.vendorName})`);
        }
      }

      onSuccess({
        addedToCurrentPoCount,
        createdSeparatePoNumbers,
        poWasSentOrPartial: po.status === 'SENT' || po.status === 'PARTIALLY_RECEIVED',
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update Purchase Order.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/60 backdrop-blur-xs p-0 sm:p-4">
      <div className="bg-white w-full sm:max-w-3xl max-h-[94vh] sm:max-h-[90vh] rounded-t-2xl sm:rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-4 sm:px-6 py-4 border-b border-slate-200 bg-slate-50 flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-bold bg-indigo-100 text-indigo-800 border border-indigo-200">
                <PackagePlus className="w-3.5 h-3.5" />
                Add More Items
              </span>
              <span className="text-xs font-semibold text-slate-500">
                {po.poNumber} • {po.vendorName}
              </span>
              <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-slate-200 text-slate-700">
                {po.status.replace('_', ' ')}
              </span>
            </div>
            <h3 className="text-base sm:text-lg font-bold text-slate-900 mt-1">
              Add Additional Items to Existing PO
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Preserves all existing ordered &amp; received items on {po.poNumber}. No duplicate PO is created.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="p-2 rounded-lg text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 transition-colors"
            aria-label="Close modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs sm:text-sm font-medium flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Partially Received Warning + Confirmation Gate */}
          {isPartiallyReceived && (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 space-y-2">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div className="text-xs sm:text-sm">
                  <p className="font-bold">Partially Received PO Confirmation Required</p>
                  <p className="text-amber-800 mt-0.5">
                    Previously received quantities and stock entries on {po.poNumber} will stay untouched.
                    Newly added items will be tracked separately as pending delivery.
                  </p>
                </div>
              </div>
              <label className="flex items-start gap-2.5 pt-1 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={confirmPartialAddition}
                  onChange={(e) => setConfirmPartialAddition(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-amber-400 text-indigo-600 focus:ring-indigo-500"
                />
                <span className="text-xs font-semibold text-amber-950">
                  I confirm adding these items to partially received PO #{po.poNumber} without duplicating already received stock.
                </span>
              </label>
            </div>
          )}

          {/* Search Bar + Custom Item Toggle */}
          <div className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search inventory items by name, category, unit, or primary vendor..."
                className="w-full pl-9 pr-3 py-2.5 text-sm border border-slate-300 rounded-xl focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
              />
            </div>
            <button
              type="button"
              onClick={() => setShowCustomForm((v) => !v)}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl text-xs font-bold border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 transition-colors shrink-0"
            >
              <Plus className="w-4 h-4" />
              {showCustomForm ? 'Hide Custom Item' : 'Add Custom Item'}
            </button>
          </div>

          {/* Inline Custom Item Form */}
          {showCustomForm && (
            <div className="p-3.5 rounded-xl border border-indigo-200 bg-indigo-50/50 space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-xs font-bold text-indigo-900">
                  Custom Item (Not in Inventory — added to {po.vendorName}&apos;s PO)
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                <div className="sm:col-span-5">
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                    Item Name *
                  </label>
                  <input
                    type="text"
                    value={customName}
                    onChange={(e) => setCustomName(e.target.value)}
                    placeholder="e.g., Special Packaging Box"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                    Unit *
                  </label>
                  <input
                    type="text"
                    value={customUnit}
                    onChange={(e) => setCustomUnit(e.target.value)}
                    placeholder="Kg / Pcs"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                    Order Qty *
                  </label>
                  <input
                    type="number"
                    min="0.01"
                    step="any"
                    value={customQty}
                    onChange={(e) => setCustomQty(e.target.value)}
                    placeholder="0"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                  />
                </div>
                <div className="sm:col-span-3">
                  <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                    Est. Rate (₹)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={customRate}
                    onChange={(e) => setCustomRate(e.target.value)}
                    placeholder="0.00"
                    className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white"
                  />
                </div>
              </div>
              <ItemTaxDiscountControls
                idPrefix="add-po-custom"
                supplyType={poSupplyType}
                values={customTaxDisc}
                computed={computePurchaseLineTaxDiscount({
                  quantity: parseFloat(customQty) || 0,
                  unitRate: parseFloat(customRate) || 0,
                  supplyType: poSupplyType,
                  ...customTaxDisc,
                })}
                onChange={(patch) => setCustomTaxDisc((prev) => ({ ...prev, ...patch }))}
              />
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={handleAddCustomRow}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold bg-indigo-600 text-white hover:bg-indigo-700"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Custom Item to Selection
                </button>
              </div>
            </div>
          )}

          {/* Inventory Item Selector List */}
          <div className="border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs font-bold text-slate-600">
              <span>Inventory Items ({activeItems.length})</span>
              <span>Items for {po.vendorName} shown first</span>
            </div>
            <div className="max-h-64 overflow-y-auto divide-y divide-slate-100">
              {activeItems.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">
                  No matching inventory items found. Use &quot;Add Custom Item&quot; above if needed.
                </div>
              ) : (
                activeItems.map((item) => {
                  const selected = selectedMap[item.id];
                  const isSelected = Boolean(selected);
                  const currentStock = getAuthoritativeAvailableStock(item);
                  const currentRate =
                    Number(item.lastPurchaseRate) ||
                    Number(item.currentItemRate) ||
                    getAuthoritativeAverageRate(item) ||
                    0;
                  const primaryVendorName =
                    (item.primaryVendorId && vendorById.get(item.primaryVendorId)?.name) ||
                    item.primaryVendorName ||
                    'Unassigned';
                  const isDifferentVendor =
                    Boolean(item.primaryVendorId) && item.primaryVendorId !== po.vendorId;
                  const alreadyInPo = existingPoItemIds.has(item.id);

                  return (
                    <div
                      key={item.id}
                      className={`p-3 transition-colors ${
                        isSelected
                          ? isDifferentVendor
                            ? 'bg-amber-50/70'
                            : 'bg-indigo-50/60'
                          : 'hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <button
                          type="button"
                          onClick={() => toggleSelectItem(item)}
                          className="flex items-start gap-2.5 text-left flex-1 min-w-0"
                        >
                          <div
                            className={`mt-0.5 w-5 h-5 rounded-md border flex items-center justify-center shrink-0 transition-colors ${
                              isSelected
                                ? isDifferentVendor
                                  ? 'bg-amber-500 border-amber-500 text-white'
                                  : 'bg-indigo-600 border-indigo-600 text-white'
                                : 'border-slate-300 bg-white'
                            }`}
                          >
                            {isSelected && <Check className="w-3.5 h-3.5" />}
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-sm font-bold text-slate-900 truncate">
                                {item.name}
                              </span>
                              {alreadyInPo && (
                                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-200 text-slate-700">
                                  Already on PO (+qty)
                                </span>
                              )}
                              {isDifferentVendor && (
                                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200">
                                  Different Vendor
                                </span>
                              )}
                              {item.barcode && (
                                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
                                  {item.barcode}
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-500 mt-0.5 flex items-center gap-2 flex-wrap">
                              <span>
                                Stock: <strong className="text-slate-700">{currentStock} {item.unit}</strong>
                              </span>
                              <span>•</span>
                              <span>
                                Rate: <strong className="text-slate-700">₹{currentRate.toFixed(2)}/{item.unit}</strong>
                              </span>
                              <span>•</span>
                              <span>
                                Vendor: <strong className={isDifferentVendor ? 'text-amber-700' : 'text-slate-700'}>{primaryVendorName}</strong>
                              </span>
                            </div>
                          </div>
                        </button>
                      </div>

                      {isSelected && selected && (() => {
                        const selComputed = computePurchaseLineTaxDiscount({
                          quantity: selected.orderedQty,
                          rate: selected.estimatedRate,
                          supplyType: poSupplyType,
                          discountEnabled: selected.discountEnabled,
                          discountType: selected.discountType,
                          discountValue: selected.discountValue,
                          gstEnabled: selected.gstEnabled,
                          gstPercent: selected.gstPercent,
                          hsnSac: selected.hsnSac,
                        });
                        return (
                          <div className="mt-2.5 pl-7 space-y-2">
                            <div className="grid grid-cols-3 gap-2 items-end">
                              <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase mb-1">
                                  Add Qty ({item.unit})
                                </label>
                                <input
                                  type="number"
                                  min="0.01"
                                  step="any"
                                  value={selected.orderedQty || ''}
                                  onChange={(e) => updateSelectedQty(item.id, e.target.value)}
                                  className="w-full px-2.5 py-1.5 text-sm font-bold border border-indigo-300 rounded-lg bg-white"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-bold text-slate-500 uppercase mb-1">
                                  Est. Rate (₹)
                                </label>
                                <input
                                  type="number"
                                  min="0"
                                  step="any"
                                  value={selected.estimatedRate}
                                  onChange={(e) => updateSelectedRate(item.id, e.target.value)}
                                  className="w-full px-2.5 py-1.5 text-sm font-semibold border border-slate-300 rounded-lg bg-white"
                                />
                              </div>
                              <div className="text-right pb-1.5">
                                <span className="block text-[10px] font-bold text-slate-500 uppercase">
                                  Est. Final
                                </span>
                                <span className="text-sm font-bold text-slate-900">
                                  ₹{selComputed.finalAmount.toFixed(2)}
                                </span>
                              </div>
                            </div>
                            <ItemTaxDiscountControls
                              idPrefix={`add-more-${item.id}`}
                              supplyType={poSupplyType}
                              values={{
                                discountEnabled: selected.discountEnabled,
                                discountType: selected.discountType,
                                discountValue: selected.discountValue,
                                gstEnabled: selected.gstEnabled,
                                gstPercent: selected.gstPercent,
                                hsnSac: selected.hsnSac,
                              }}
                              computed={selComputed}
                              onChange={(patch) => updateSelectedTaxDiscount(item.id, patch)}
                            />
                          </div>
                        );
                      })()}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Custom Items List */}
          {customItems.length > 0 && (
            <div className="border border-indigo-200 rounded-xl p-3 bg-indigo-50/40 space-y-2">
              <p className="text-xs font-bold text-indigo-900">
                Custom Items to Add to {po.poNumber} ({customItems.length})
              </p>
              {customItems.map((c) => {
                const cComputed = computePurchaseLineTaxDiscount({
                  quantity: c.orderedQty,
                  rate: c.estimatedRate,
                  supplyType: poSupplyType,
                  discountEnabled: c.discountEnabled,
                  discountType: c.discountType,
                  discountValue: c.discountValue,
                  gstEnabled: c.gstEnabled,
                  gstPercent: c.gstPercent,
                  hsnSac: c.hsnSac,
                });
                return (
                  <div
                    key={c.tempId}
                    className="flex items-center justify-between gap-2 bg-white px-3 py-2 rounded-lg border border-indigo-100 text-xs"
                  >
                    <div>
                      <span className="font-bold text-slate-900">{c.itemName}</span>
                      <span className="ml-2 text-slate-500">
                        {c.orderedQty} {c.unit} × ₹{c.estimatedRate.toFixed(2)}
                        {cComputed.discountAmount > 0 && ` (-₹${cComputed.discountAmount.toFixed(2)})`}
                        {cComputed.gstAmount > 0 && ` (+${cComputed.gstPercent}% GST)`}
                        {' = '}
                        <strong className="text-slate-800">
                          ₹{cComputed.finalAmount.toFixed(2)}
                        </strong>
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setCustomItems((prev) => prev.filter((item) => item.tempId !== c.tempId))
                      }
                      className="p-1 text-rose-500 hover:text-rose-700"
                      title="Remove custom item"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Different-Vendor Warning & Separate PO Option */}
          {differentVendorGroups.length > 0 && (
            <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-300 space-y-2.5">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div className="text-xs text-amber-950">
                  <p className="font-bold">
                    Different Primary Vendor Detected ({differentVendorItemsCount} item
                    {differentVendorItemsCount > 1 ? 's' : ''})
                  </p>
                  <p className="mt-0.5 text-amber-800">
                    Items belonging to another vendor are never mixed into {po.vendorName}&apos;s PO #{po.poNumber}.
                  </p>
                </div>
              </div>
              <div className="space-y-1.5 pl-6">
                {differentVendorGroups.map((grp) => (
                  <div
                    key={grp.vendorId}
                    className="text-xs bg-white/80 border border-amber-200 rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2"
                  >
                    <span className="font-bold text-amber-950">{grp.vendorName}</span>
                    <span className="text-amber-800 truncate">
                      {grp.entries.map((e) => `${e.item.name} (${e.orderedQty} ${e.item.unit})`).join(', ')}
                    </span>
                  </div>
                ))}
              </div>
              <label className="flex items-center gap-2 pl-6 pt-1 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={createSeparatePosForDifferentVendors}
                  onChange={(e) => setCreateSeparatePosForDifferentVendors(e.target.checked)}
                  className="h-4 w-4 rounded border-amber-400 text-indigo-600 focus:ring-indigo-500"
                />
                <span className="text-xs font-bold text-amber-950">
                  Create {differentVendorGroups.length} separate PO{differentVendorGroups.length > 1 ? 's' : ''} for these vendor{differentVendorGroups.length > 1 ? 's' : ''} automatically
                </span>
              </label>
            </div>
          )}

          {/* Optional Note */}
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">
              Addition Note (Optional — recorded in PO revision audit log)
            </label>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={200}
              placeholder="e.g., Added extra weekend prep requirement"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-xl"
            />
          </div>
        </div>

        {/* Sticky Footer */}
        <div className="px-4 sm:px-6 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="text-xs text-slate-600 space-y-0.5">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-bold text-slate-900">
                +{currentPoItemsCount} item{currentPoItemsCount === 1 ? '' : 's'} to {po.poNumber}
              </span>
              {currentPoAddedEstimate > 0 && (
                <span className="text-indigo-700 font-bold">
                  (Est. +₹{currentPoAddedEstimate.toLocaleString('en-IN', { minimumFractionDigits: 2 })})
                </span>
              )}
            </div>
            {createSeparatePosForDifferentVendors && differentVendorGroups.length > 0 && (
              <div className="text-amber-700 font-semibold flex items-center gap-1">
                <Sparkles className="w-3.5 h-3.5" />
                Plus {differentVendorGroups.length} separate PO{differentVendorGroups.length > 1 ? 's' : ''} for other vendor{differentVendorGroups.length > 1 ? 's' : ''}
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 justify-end">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="px-4 py-2.5 rounded-xl text-xs sm:text-sm font-bold text-slate-700 bg-white border border-slate-300 hover:bg-slate-100"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={
                submitting ||
                (currentPoItemsCount === 0 &&
                  (!createSeparatePosForDifferentVendors || differentVendorGroups.length === 0)) ||
                (isPartiallyReceived && currentPoItemsCount > 0 && !confirmPartialAddition)
              }
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl text-xs sm:text-sm font-bold text-white bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed shadow-sm"
            >
              {submitting ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Updating PO...
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4" />
                  Save &amp; Update PO
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
