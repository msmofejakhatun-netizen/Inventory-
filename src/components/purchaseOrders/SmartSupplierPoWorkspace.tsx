import React, { useState, useMemo, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  Search,
  X,
  Trash2,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  CheckCircle2,
  Send,
  RefreshCw,
  Building2,
  Package,
  Phone,
  ArrowLeft,
  MessageSquare,
  ExternalLink,
  Check,
  ShoppingBag,
  User,
} from 'lucide-react';
import { doc, updateDoc } from 'firebase/firestore';
import { db } from '../../firebase/config';
import { Item, Vendor, PurchaseOrder, UserRole } from '../../types';
import {
  createPurchaseOrder,
  updatePurchaseOrderStatus,
  updateVendorContact,
} from '../../services/restaurantService';
import { sendPoViaWhatsAppApi } from '../../services/whatsappClient';
import {
  computePurchaseDocumentTotals,
  computePurchaseLineTaxDiscount,
  type ComputedDocumentTotals,
  type ComputedTaxDiscountLine,
  type DiscountType,
  type GstSupplyType,
  type RoundOffMode,
} from '../../utils/purchaseTaxDiscount';
import {
  ItemTaxDiscountControls,
  PurchaseTotalsSummaryCard,
  SupplyTypeSelector,
  type ItemTaxDiscountControlValues,
} from './ItemTaxDiscountEditor';

export interface SelectedPoDraftItem {
  item: Item;
  qtyInput: string; // Strictly empty string "" initially — manual entry only
  rateInput: string; // Prefilled with item master rate, editable for PO estimate
  vendorOverrideId?: string; // Optional per-item manual vendor override for this PO
  discountEnabled: boolean;
  discountType: DiscountType;
  discountValue: number;
  gstEnabled: boolean;
  gstPercent: number;
  hsnSac: string;
}

export interface ResolvedVendorInfo {
  hasValidVendor: boolean;
  vendorId: string;
  vendorName: string;
  vendorPhone: string;
  source: 'override' | 'primary' | 'selected' | 'none';
}

export interface SupplierOrderGroup {
  vendorId: string;
  vendorName: string;
  vendorPhone: string;
  totals: ComputedDocumentTotals;
  items: {
    item: Item;
    orderedQty: number;
    unit: string;
    estimatedRate: number;
    estimatedAmount: number;
    discountEnabled: boolean;
    discountType: DiscountType;
    discountValue: number;
    gstEnabled: boolean;
    gstPercent: number;
    hsnSac: string;
    computed: ComputedTaxDiscountLine;
  }[];
}

export type VendorDispatchStateStatus = 'IDLE' | 'SENDING' | 'SENT' | 'FAILED';

export interface VendorDispatchRecord {
  vendorId: string;
  vendorName: string;
  vendorPhone: string;
  items: SupplierOrderGroup['items'];
  createdPoId?: string;
  poNumber?: string;
  poObject?: PurchaseOrder;
  messageBody?: string;
  status: VendorDispatchStateStatus;
  whatsappMessageId?: string;
  errorMessage?: string;
}

export interface CreatedPurchaseOrderSummary {
  poId: string;
  poNumber: string;
  vendorId: string;
  vendorName: string;
  itemCount: number;
}

interface SmartSupplierPoWorkspaceProps {
  isOpen: boolean;
  onClose: () => void;
  restaurantId: string;
  restaurantName: string;
  currencySymbol: string;
  items: Item[];
  vendors: Vendor[];
  userUid: string;
  userName: string;
  userRole: UserRole | null;
  whatsAppConnected: boolean;
  onOrderSentOrUpdated?: () => void;
  onOrdersCreated?: (createdOrders: CreatedPurchaseOrderSummary[]) => void;
}

/**
 * Formats the strict no-price WhatsApp Purchase Order text message.
 * Contains ONLY ITEM NAME + QUANTITY + UNIT.
 * Strictly excludes rates, prices, amounts, totals, or currency values.
 */
export function formatSupplierWhatsAppOrderMessage(params: {
  restaurantName: string;
  poNumber: string;
  items: { itemName: string; orderedQty: number; unit: string }[];
}): string {
  const { restaurantName, poNumber, items } = params;
  const rows = items
    .map((it) => {
      const cleanName = (it.itemName || 'Item').trim();
      const paddedName =
        cleanName.length > 20 ? `${cleanName.slice(0, 19)} ` : cleanName.padEnd(20, ' ');
      const paddedQty = String(it.orderedQty).padEnd(9, ' ');
      const cleanUnit = (it.unit || '').trim();
      return `${paddedName} ${paddedQty} ${cleanUnit}`;
    })
    .join('\n');

  return `PURCHASE ORDER

Restaurant: ${restaurantName || 'STOQO Restaurant'}
PO No: ${poNumber}

ITEM                 QTY       UNIT

${rows}

Please confirm availability and delivery time.`;
}

function getVendorContactLine(vendor: Vendor): string {
  const parts: string[] = [];
  const phone = (vendor.phone || vendor.mobile || '').trim();
  if (phone) parts.push(phone);
  if (vendor.contactPerson?.trim()) parts.push(vendor.contactPerson.trim());
  if (vendor.email?.trim()) parts.push(vendor.email.trim());
  return parts.length > 0 ? parts.join(' · ') : 'No contact details saved';
}

export const SmartSupplierPoWorkspace: React.FC<SmartSupplierPoWorkspaceProps> = ({
  isOpen,
  onClose,
  restaurantId,
  restaurantName,
  currencySymbol,
  items,
  vendors,
  userUid,
  userName,
  userRole,
  onOrderSentOrUpdated,
  onOrdersCreated,
}) => {
  // Top-level searchable Select Vendor state
  const [selectedVendorId, setSelectedVendorId] = useState<string>('');
  const [isVendorDropdownOpen, setIsVendorDropdownOpen] = useState(false);
  const [vendorSearchQuery, setVendorSearchQuery] = useState('');

  // Unified GST Supply Type & Round-Off state for PO estimate
  const [supplyType, setSupplyType] = useState<GstSupplyType>('INTRA_STATE');
  const [roundOffMode, setRoundOffMode] = useState<RoundOffMode>('AUTO');
  const [manualRoundOff, setManualRoundOff] = useState<number>(0);

  // Item search & selected items state
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearchFocused, setIsSearchFocused] = useState(false);
  const [selectedItems, setSelectedItems] = useState<SelectedPoDraftItem[]>([]);
  const [step, setStep] = useState<'BUILD' | 'PREVIEW' | 'DISPATCH'>('BUILD');
  const [validationError, setValidationError] = useState<string | null>(null);

  // Direct PO placement state (creates DRAFT POs without sending WhatsApp automatically)
  const [isPlacingOrder, setIsPlacingOrder] = useState(false);
  const placeOrderLockRef = useRef(false);

  // Expandable supplier groups in Preview & Dispatch steps
  const [expandedVendorIds, setExpandedVendorIds] = useState<Record<string, boolean>>({});

  // Per-vendor dispatch records (for creation, sending, status display, and non-duplicating retry)
  const [dispatchRecords, setDispatchRecords] = useState<Record<string, VendorDispatchRecord>>({});
  const [isDispatchingAll, setIsDispatchingAll] = useState(false);

  // Inline vendor phone quick-edit inside Preview / Dispatch
  const [editingVendorPhone, setEditingVendorPhone] = useState<Record<string, string>>({});
  const [savingVendorPhoneId, setSavingVendorPhoneId] = useState<string | null>(null);

  // Optional save-as-primary-vendor action for items missing a Primary Vendor in Item Master
  const [savingItemVendorId, setSavingItemVendorId] = useState<string | null>(null);

  const vendorDropdownRef = useRef<HTMLDivElement>(null);
  const vendorSearchInputRef = useRef<HTMLInputElement>(null);
  const searchContainerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const qtyInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const mobileQtyInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const workspaceBodyRef = useRef<HTMLDivElement>(null);

  // Lock background page scroll while full-screen workspace is open (prevents Android scroll bleed)
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  // Reset workspace state when opened
  useEffect(() => {
    if (isOpen) {
      setSelectedVendorId('');
      setIsVendorDropdownOpen(false);
      setVendorSearchQuery('');
      setSupplyType('INTRA_STATE');
      setRoundOffMode('AUTO');
      setManualRoundOff(0);
      setSearchQuery('');
      setIsSearchFocused(false);
      setSelectedItems([]);
      setStep('BUILD');
      setValidationError(null);
      setIsPlacingOrder(false);
      placeOrderLockRef.current = false;
      setExpandedVendorIds({});
      setDispatchRecords({});
      setIsDispatchingAll(false);
      setEditingVendorPhone({});
      setSavingItemVendorId(null);
    }
  }, [isOpen]);

  // Close item search autocomplete dropdown when clicking outside
  useEffect(() => {
    if (!isSearchFocused) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if (
        searchContainerRef.current &&
        !searchContainerRef.current.contains(e.target as Node)
      ) {
        setIsSearchFocused(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [isSearchFocused]);

  // Close vendor selector dropdown when clicking outside
  useEffect(() => {
    if (!isVendorDropdownOpen) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if (
        vendorDropdownRef.current &&
        !vendorDropdownRef.current.contains(e.target as Node)
      ) {
        setIsVendorDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [isVendorDropdownOpen]);

  // Sorted vendors list from Firestore
  const sortedVendors = useMemo(
    () => [...vendors].sort((a, b) => (a.name || '').localeCompare(b.name || '')),
    [vendors]
  );

  // Filtered vendors for searchable vendor dropdown
  const filteredVendors = useMemo(() => {
    const q = vendorSearchQuery.trim().toLowerCase();
    if (!q) return sortedVendors;
    return sortedVendors.filter(
      (v) =>
        (v.name || '').toLowerCase().includes(q) ||
        (v.phone || '').toLowerCase().includes(q) ||
        (v.mobile || '').toLowerCase().includes(q) ||
        (v.contactPerson || '').toLowerCase().includes(q)
    );
  }, [sortedVendors, vendorSearchQuery]);

  const selectedVendorObj = useMemo(
    () => vendors.find((v) => v.id === selectedVendorId) || null,
    [vendors, selectedVendorId]
  );

  // Active (non-archived) inventory items
  const activeInventoryItems = useMemo(
    () => items.filter((i) => i.status !== 'inactive'),
    [items]
  );

  // Resolve an item's raw Primary Vendor from Item Master
  const resolvePrimaryVendor = (item: Item): ResolvedVendorInfo => {
    const rawVendorId = (item.primaryVendorId || '').trim();
    const rawVendorName = (item.primaryVendorName || '').trim();

    if (rawVendorId) {
      const byId = vendors.find((v) => v.id === rawVendorId);
      if (byId) {
        return {
          hasValidVendor: true,
          vendorId: byId.id,
          vendorName: byId.name,
          vendorPhone: byId.phone || byId.mobile || '',
          source: 'primary',
        };
      }
    }

    if (rawVendorName) {
      const byName = vendors.find(
        (v) => v.name.trim().toLowerCase() === rawVendorName.toLowerCase()
      );
      if (byName) {
        return {
          hasValidVendor: true,
          vendorId: byName.id,
          vendorName: byName.name,
          vendorPhone: byName.phone || byName.mobile || '',
          source: 'primary',
        };
      }
      if (rawVendorId) {
        return {
          hasValidVendor: true,
          vendorId: rawVendorId,
          vendorName: rawVendorName,
          vendorPhone: '',
          source: 'primary',
        };
      }
    }

    return {
      hasValidVendor: false,
      vendorId: '',
      vendorName: '',
      vendorPhone: '',
      source: 'none',
    };
  };

  // Resolve effective vendor for a selected item:
  // 1) Explicit per-item override (from row/group selector)
  // 2) Item's Primary Vendor (preserves multi-vendor automatic grouping)
  // 3) Top-selected default Vendor (for items without a Primary Vendor)
  const resolveEffectiveVendor = (
    item: Item,
    vendorOverrideId?: string
  ): ResolvedVendorInfo => {
    if (vendorOverrideId) {
      const overrideVendor = vendors.find((v) => v.id === vendorOverrideId);
      if (overrideVendor) {
        return {
          hasValidVendor: true,
          vendorId: overrideVendor.id,
          vendorName: overrideVendor.name,
          vendorPhone: overrideVendor.phone || overrideVendor.mobile || '',
          source: 'override',
        };
      }
    }

    const primary = resolvePrimaryVendor(item);
    if (primary.hasValidVendor) {
      return primary;
    }

    if (selectedVendorObj) {
      return {
        hasValidVendor: true,
        vendorId: selectedVendorObj.id,
        vendorName: selectedVendorObj.name,
        vendorPhone: selectedVendorObj.phone || selectedVendorObj.mobile || '',
        source: 'selected',
      };
    }

    return {
      hasValidVendor: false,
      vendorId: '',
      vendorName: '',
      vendorPhone: '',
      source: 'none',
    };
  };

  const getItemDefaultRate = (item: Item): number => {
    if (
      item.currentItemRate !== undefined &&
      item.currentItemRate !== null &&
      !Number.isNaN(Number(item.currentItemRate))
    ) {
      return Math.max(0, Number(item.currentItemRate));
    }
    return Math.max(0, Number(item.lastPurchaseRate || item.averageStockRate || 0));
  };

  // Keep selected items synced with live Firestore item updates
  const syncedSelectedItems = useMemo(() => {
    return selectedItems.map((entry) => {
      const latestItem = items.find((i) => i.id === entry.item.id) || entry.item;
      return {
        ...entry,
        item: latestItem,
      };
    });
  }, [selectedItems, items]);

  const selectedItemIdsSet = useMemo(
    () => new Set(syncedSelectedItems.map((s) => s.item.id)),
    [syncedSelectedItems]
  );

  // Suggested Primary Vendor(s) inferred from currently selected items
  const suggestedPrimaryVendors = useMemo(() => {
    const seen = new Map<string, { id: string; name: string; phone: string }>();
    for (const entry of syncedSelectedItems) {
      const p = resolvePrimaryVendor(entry.item);
      if (p.hasValidVendor && !seen.has(p.vendorId)) {
        seen.set(p.vendorId, { id: p.vendorId, name: p.vendorName, phone: p.vendorPhone });
      }
    }
    return Array.from(seen.values());
  }, [syncedSelectedItems, vendors]);

  // Search autocomplete suggestions (matches by item name or category)
  const searchResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const pool = activeInventoryItems;
    if (!q) {
      return pool.slice(0, 25);
    }
    return pool
      .filter(
        (it) =>
          it.name.toLowerCase().includes(q) ||
          (it.category || '').toLowerCase().includes(q)
      )
      .slice(0, 30);
  }, [activeInventoryItems, searchQuery]);

  const focusItemQtyInput = (itemId: string) => {
    setTimeout(() => {
      const desktopEl = qtyInputRefs.current[itemId];
      const mobileEl = mobileQtyInputRefs.current[itemId];
      if (desktopEl && desktopEl.offsetParent !== null) {
        desktopEl.focus();
      } else if (mobileEl && mobileEl.offsetParent !== null) {
        mobileEl.focus();
      }
    }, 60);
  };

  // Select an item from search results (prevents duplicates, sets quantity to EMPTY "")
  const handleSelectItemFromSearch = (item: Item) => {
    setValidationError(null);
    if (selectedItemIdsSet.has(item.id)) {
      setIsSearchFocused(false);
      focusItemQtyInput(item.id);
      return;
    }

    const defaultRate = getItemDefaultRate(item);
    setSelectedItems((prev) => [
      ...prev,
      {
        item,
        qtyInput: '', // MUST initially be EMPTY — manual entry by user
        rateInput: defaultRate > 0 ? String(defaultRate) : '',
        discountEnabled: false,
        discountType: 'PERCENT',
        discountValue: 0,
        gstEnabled: false,
        gstPercent: 0,
        hsnSac: '',
      },
    ]);
    setSearchQuery('');
    setIsSearchFocused(false);
    focusItemQtyInput(item.id);
  };

  const handleQtyChange = (itemId: string, rawValue: string) => {
    if (validationError) setValidationError(null);
    setSelectedItems((prev) =>
      prev.map((entry) =>
        entry.item.id === itemId ? { ...entry, qtyInput: rawValue } : entry
      )
    );
  };

  const handleRateChange = (itemId: string, rawValue: string) => {
    if (validationError) setValidationError(null);
    setSelectedItems((prev) =>
      prev.map((entry) =>
        entry.item.id === itemId ? { ...entry, rateInput: rawValue } : entry
      )
    );
  };

  const handleItemTaxDiscountChange = (
    itemId: string,
    patch: Partial<ItemTaxDiscountControlValues>
  ) => {
    if (validationError) setValidationError(null);
    setSelectedItems((prev) =>
      prev.map((entry) =>
        entry.item.id === itemId ? { ...entry, ...patch } : entry
      )
    );
  };

  const handleItemVendorChange = (itemId: string, newVendorId: string) => {
    if (validationError) setValidationError(null);
    setSelectedItems((prev) =>
      prev.map((entry) =>
        entry.item.id === itemId
          ? { ...entry, vendorOverrideId: newVendorId || undefined }
          : entry
      )
    );
  };

  const handleGroupVendorChange = (fromVendorId: string, toVendorId: string) => {
    if (!toVendorId || fromVendorId === toVendorId) return;
    if (validationError) setValidationError(null);
    setSelectedItems((prev) =>
      prev.map((entry) => {
        const currentResolved = resolveEffectiveVendor(entry.item, entry.vendorOverrideId);
        if (currentResolved.vendorId === fromVendorId) {
          return { ...entry, vendorOverrideId: toVendorId };
        }
        return entry;
      })
    );
  };

  const handleApplyTopVendorToAllItems = () => {
    if (!selectedVendorId) return;
    if (validationError) setValidationError(null);
    setSelectedItems((prev) =>
      prev.map((entry) => ({
        ...entry,
        vendorOverrideId: selectedVendorId,
      }))
    );
  };

  const handleRemoveItem = (itemId: string) => {
    if (validationError) setValidationError(null);
    setSelectedItems((prev) => prev.filter((entry) => entry.item.id !== itemId));
  };

  // Optional convenience button to also save a chosen vendor as the item's Primary Vendor in Item Master
  const handleSaveAsPrimaryVendor = async (itemId: string, vendorId: string) => {
    if (!restaurantId || !vendorId) return;
    const vendorObj = vendors.find((v) => v.id === vendorId);
    if (!vendorObj) return;

    try {
      setSavingItemVendorId(itemId);
      const itemRef = doc(db, 'restaurants', restaurantId, 'items', itemId);
      await updateDoc(itemRef, {
        primaryVendorId: vendorObj.id,
        primaryVendorName: vendorObj.name,
        updatedAt: new Date().toISOString(),
      });
      setValidationError(null);
    } catch (err: any) {
      setValidationError(
        err?.message || 'Unable to save Primary Vendor to Item Master.'
      );
    } finally {
      setSavingItemVendorId(null);
    }
  };

  // Identify items missing ANY resolved vendor (neither override, Primary Vendor, nor top-selected Vendor)
  const itemsMissingVendor = useMemo(() => {
    return syncedSelectedItems.filter(
      (entry) => !resolveEffectiveVendor(entry.item, entry.vendorOverrideId).hasValidVendor
    );
  }, [syncedSelectedItems, vendors, selectedVendorObj]);

  // Identify items with empty or invalid quantity
  const itemsWithInvalidQty = useMemo(() => {
    return syncedSelectedItems.filter((entry) => {
      const trimmed = entry.qtyInput.trim();
      if (!trimmed) return true;
      const n = Number(trimmed);
      return !Number.isFinite(n) || n <= 0;
    });
  }, [syncedSelectedItems]);

  // Automatic Supplier-Wise Grouping (respects Primary Vendor + per-item overrides + top-selected default)
  const supplierGroups = useMemo<SupplierOrderGroup[]>(() => {
    const rawMap = new Map<
      string,
      {
        vendorId: string;
        vendorName: string;
        vendorPhone: string;
        items: SupplierOrderGroup['items'];
      }
    >();

    for (const entry of syncedSelectedItems) {
      const vInfo = resolveEffectiveVendor(entry.item, entry.vendorOverrideId);
      if (!vInfo.hasValidVendor) continue;

      const parsedQty = Number(entry.qtyInput.trim());
      const validQty = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 0;
      const parsedRate =
        entry.rateInput.trim() === '' ? 0 : Number(entry.rateInput.trim());
      const estRate =
        Number.isFinite(parsedRate) && parsedRate >= 0
          ? parsedRate
          : getItemDefaultRate(entry.item);

      const computed = computePurchaseLineTaxDiscount({
        quantity: validQty,
        rate: estRate,
        supplyType,
        discountEnabled: entry.discountEnabled,
        discountType: entry.discountType,
        discountValue: entry.discountValue,
        gstEnabled: entry.gstEnabled,
        gstPercent: entry.gstPercent,
        hsnSac: entry.hsnSac,
      });

      if (!rawMap.has(vInfo.vendorId)) {
        rawMap.set(vInfo.vendorId, {
          vendorId: vInfo.vendorId,
          vendorName: vInfo.vendorName,
          vendorPhone: vInfo.vendorPhone,
          items: [],
        });
      }

      rawMap.get(vInfo.vendorId)!.items.push({
        item: entry.item,
        orderedQty: validQty,
        unit: entry.item.unit,
        estimatedRate: estRate,
        estimatedAmount: computed.finalAmount,
        discountEnabled: entry.discountEnabled,
        discountType: entry.discountType,
        discountValue: entry.discountValue,
        gstEnabled: entry.gstEnabled,
        gstPercent: entry.gstPercent,
        hsnSac: entry.hsnSac,
        computed,
      });
    }

    return Array.from(rawMap.values()).map((grp) => ({
      ...grp,
      totals: computePurchaseDocumentTotals(
        grp.items.map((it) => it.computed),
        { supplyType, roundOffMode, manualRoundOff }
      ),
    }));
  }, [syncedSelectedItems, vendors, selectedVendorObj, supplyType, roundOffMode, manualRoundOff]);

  const overallPoTotals = useMemo<ComputedDocumentTotals>(() => {
    const computedLines = syncedSelectedItems.map((entry) => {
      const parsedQty = Number(entry.qtyInput.trim());
      const validQty = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 0;
      const parsedRate =
        entry.rateInput.trim() === '' ? 0 : Number(entry.rateInput.trim());
      const estRate =
        Number.isFinite(parsedRate) && parsedRate >= 0
          ? parsedRate
          : getItemDefaultRate(entry.item);
      return computePurchaseLineTaxDiscount({
        quantity: validQty,
        rate: estRate,
        supplyType,
        discountEnabled: entry.discountEnabled,
        discountType: entry.discountType,
        discountValue: entry.discountValue,
        gstEnabled: entry.gstEnabled,
        gstPercent: entry.gstPercent,
        hsnSac: entry.hsnSac,
      });
    });
    return computePurchaseDocumentTotals(computedLines, {
      supplyType,
      roundOffMode,
      manualRoundOff,
    });
  }, [syncedSelectedItems, supplyType, roundOffMode, manualRoundOff]);

  // Check if any selected item is currently routed to a different vendor than the top-selected vendor
  const itemsAssignedToOtherVendorsCount = useMemo(() => {
    if (!selectedVendorId) return 0;
    return syncedSelectedItems.filter((entry) => {
      const vInfo = resolveEffectiveVendor(entry.item, entry.vendorOverrideId);
      return vInfo.vendorId !== selectedVendorId;
    }).length;
  }, [syncedSelectedItems, selectedVendorId, vendors, selectedVendorObj]);

  // Common validation before placing or previewing POs
  const validateBeforeSubmit = (): boolean => {
    setValidationError(null);

    if (syncedSelectedItems.length === 0) {
      setValidationError('Please search and add at least one inventory item to order.');
      workspaceBodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
      return false;
    }

    if (itemsMissingVendor.length > 0) {
      const names = itemsMissingVendor.map((e) => e.item.name).join(', ');
      setValidationError(
        `Please select a vendor for: ${names}. Choose a vendor in "Select Vendor" at the top or pick a vendor on each item row.`
      );
      workspaceBodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
      return false;
    }

    if (itemsWithInvalidQty.length > 0) {
      const firstInvalid = itemsWithInvalidQty[0];
      setValidationError(
        `Please enter a valid quantity greater than 0 for "${firstInvalid.item.name}".`
      );
      focusItemQtyInput(firstInvalid.item.id);
      return false;
    }

    if (supplierGroups.length === 0) {
      setValidationError('No valid supplier order groups found. Please select a vendor and items.');
      return false;
    }

    return true;
  };

  // PRIMARY ACTION: Place Purchase Order(s) directly in Firestore without auto-sending WhatsApp
  const handlePlacePurchaseOrders = async () => {
    if (placeOrderLockRef.current || isPlacingOrder || isDispatchingAll) return;
    if (!validateBeforeSubmit()) return;

    placeOrderLockRef.current = true;
    setIsPlacingOrder(true);
    setValidationError(null);

    try {
      const createdSummaries: CreatedPurchaseOrderSummary[] = [];
      const baseTimestamp = Date.now();

      for (let i = 0; i < supplierGroups.length; i++) {
        const group = supplierGroups[i];
        const liveVendor = vendors.find((v) => v.id === group.vendorId);
        const phoneToUse = (
          editingVendorPhone[group.vendorId] ??
          liveVendor?.phone ??
          liveVendor?.mobile ??
          group.vendorPhone ??
          ''
        ).trim();

        const uniqueSuffix = String((baseTimestamp + i * 7) % 1000000).padStart(6, '0');
        const poNumber = `PO-${uniqueSuffix}`;

        const poItemsPayload = group.items.map((it) => ({
          itemId: it.item.id,
          itemName: it.item.name,
          unit: it.unit,
          orderedQty: it.orderedQty,
          estimatedRate: it.estimatedRate,
          estimatedAmount: it.estimatedAmount,
          reason: 'Supplier PO replenishment',
          discountEnabled: it.discountEnabled,
          discountType: it.discountType,
          discountValue: it.discountValue,
          gstEnabled: it.gstEnabled,
          gstPercent: it.gstPercent,
          hsnSac: it.hsnSac,
        }));

        const createdPoId = await createPurchaseOrder(restaurantId, {
          poNumber,
          vendorId: group.vendorId,
          vendorName: group.vendorName,
          vendorPhone: phoneToUse,
          items: poItemsPayload,
          supplyType,
          roundOffMode,
          manualRoundOff,
          actorUid: userUid,
          actorName: userName,
        });

        createdSummaries.push({
          poId: createdPoId,
          poNumber,
          vendorId: group.vendorId,
          vendorName: group.vendorName,
          itemCount: poItemsPayload.length,
        });
      }

      onOrderSentOrUpdated?.();
      if (onOrdersCreated) {
        onOrdersCreated(createdSummaries);
      } else {
        onClose();
      }
    } catch (err: any) {
      console.error('Failed to place purchase order(s):', err);
      setValidationError(
        err?.message || 'Failed to create Purchase Order in Firestore. Please try again.'
      );
      workspaceBodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
    } finally {
      placeOrderLockRef.current = false;
      setIsPlacingOrder(false);
    }
  };

  // Optional secondary action: Proceed to WhatsApp Preview & Dispatch step
  const handleProceedToPreview = () => {
    if (!validateBeforeSubmit()) return;

    const initialExpanded: Record<string, boolean> = {};
    const initialPhoneMap: Record<string, string> = {};
    supplierGroups.forEach((g) => {
      initialExpanded[g.vendorId] = true;
      initialPhoneMap[g.vendorId] = g.vendorPhone || '';
    });
    setExpandedVendorIds(initialExpanded);
    setEditingVendorPhone((prev) => ({ ...initialPhoneMap, ...prev }));
    setStep('PREVIEW');
  };

  const toggleExpandVendorGroup = (vendorId: string) => {
    setExpandedVendorIds((prev) => ({
      ...prev,
      [vendorId]: !prev[vendorId],
    }));
  };

  // Dispatch a single vendor group (creates PO once if not yet created, then sends via WhatsApp API)
  const executeSingleVendorDispatch = async (
    group: SupplierOrderGroup,
    indexOffset: number,
    existingRecord?: VendorDispatchRecord
  ): Promise<VendorDispatchRecord> => {
    const liveVendor = vendors.find((v) => v.id === group.vendorId);
    const phoneToUse = (
      editingVendorPhone[group.vendorId] ??
      existingRecord?.vendorPhone ??
      liveVendor?.phone ??
      liveVendor?.mobile ??
      group.vendorPhone ??
      ''
    ).trim();

    let createdPoId = existingRecord?.createdPoId;
    let poNumber = existingRecord?.poNumber;
    let poObject = existingRecord?.poObject;

    // Step 1: Create the separate vendor Purchase Order in Firestore ONLY ONCE
    if (!createdPoId || !poNumber || !poObject) {
      const uniqueSuffix = String((Date.now() + indexOffset * 7) % 1000000).padStart(6, '0');
      poNumber = `PO-${uniqueSuffix}`;

      const poItemsPayload = group.items.map((it) => ({
        itemId: it.item.id,
        itemName: it.item.name,
        unit: it.unit,
        orderedQty: it.orderedQty,
        estimatedRate: it.estimatedRate,
        estimatedAmount: it.estimatedAmount,
        reason: 'Supplier PO replenishment',
        discountEnabled: it.discountEnabled,
        discountType: it.discountType,
        discountValue: it.discountValue,
        gstEnabled: it.gstEnabled,
        gstPercent: it.gstPercent,
        hsnSac: it.hsnSac,
      }));

      createdPoId = await createPurchaseOrder(restaurantId, {
        poNumber,
        vendorId: group.vendorId,
        vendorName: group.vendorName,
        vendorPhone: phoneToUse,
        items: poItemsPayload,
        supplyType,
        roundOffMode,
        manualRoundOff,
        actorUid: userUid,
        actorName: userName,
      });

      const nowIso = new Date().toISOString();
      const totalEstimated = group.totals.finalTotal;
      poObject = {
        id: createdPoId,
        poNumber,
        vendorId: group.vendorId,
        vendorName: group.vendorName,
        vendorPhone: phoneToUse,
        status: 'DRAFT',
        supplyType,
        roundOffMode,
        roundOff: group.totals.roundOff,
        grossSubtotal: group.totals.grossSubtotal,
        totalDiscount: group.totals.totalDiscount,
        taxableValue: group.totals.taxableValue,
        cgstTotal: group.totals.cgstTotal,
        sgstTotal: group.totals.sgstTotal,
        igstTotal: group.totals.igstTotal,
        totalGst: group.totals.totalGst,
        items: group.items.map((i) => ({
          itemId: i.item.id,
          itemName: i.item.name,
          unit: i.unit,
          orderedQty: i.orderedQty,
          recommendedQuantity: i.orderedQty,
          estimatedRate: i.estimatedRate,
          estimatedAmount: i.computed.finalAmount,
          reason: 'Supplier PO replenishment',
          receivedQty: 0,
          missingQty: i.orderedQty,
          previouslyReceivedQty: 0,
          itemStatus: 'MISSING',
          hsnSac: i.computed.hsnSac,
          grossAmount: i.computed.grossAmount,
          discountEnabled: i.computed.discountEnabled,
          discountType: i.computed.discountType,
          discountValue: i.computed.discountValue,
          discountAmount: i.computed.discountAmount,
          taxableAmount: i.computed.taxableAmount,
          gstEnabled: i.computed.gstEnabled,
          gstPercent: i.computed.gstPercent,
          cgstPercent: i.computed.cgstPercent,
          cgstAmount: i.computed.cgstAmount,
          sgstPercent: i.computed.sgstPercent,
          sgstAmount: i.computed.sgstAmount,
          igstPercent: i.computed.igstPercent,
          igstAmount: i.computed.igstAmount,
          gstAmount: i.computed.gstAmount,
          finalAmount: i.computed.finalAmount,
          effectiveUnitCost: i.computed.effectiveUnitCost,
        })),
        totalEstimatedAmount: totalEstimated,
        estimatedTotal: totalEstimated,
        actualReceivedTotal: 0,
        restaurantId,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    }

    // Step 2: Format no-price WhatsApp message containing ONLY this vendor's items
    const messageBody = formatSupplierWhatsAppOrderMessage({
      restaurantName,
      poNumber,
      items: group.items.map((it) => ({
        itemName: it.item.name,
        orderedQty: it.orderedQty,
        unit: it.unit,
      })),
    });

    // Step 3: Send via official WhatsApp Business Cloud API
    try {
      const sendRes = await sendPoViaWhatsAppApi({
        restaurantId,
        purchaseOrderId: createdPoId,
        vendorId: group.vendorId,
        vendorPhone: phoneToUse,
        messageBody,
        po: poObject,
        userUid,
        userName,
        userRole: userRole || 'STOREKEEPER',
      });

      await updatePurchaseOrderStatus(
        restaurantId,
        createdPoId,
        'SENT',
        userUid,
        userName,
        {
          whatsappMessageId: sendRes.messageId,
          vendorPhone: sendRes.recipientPhone || phoneToUse,
          whatsappSessionInfo: 'Order sent via official WhatsApp Business Cloud API',
        }
      );

      onOrderSentOrUpdated?.();

      return {
        vendorId: group.vendorId,
        vendorName: group.vendorName,
        vendorPhone: sendRes.recipientPhone || phoneToUse,
        items: group.items,
        createdPoId,
        poNumber,
        poObject: {
          ...poObject,
          status: 'SENT',
          vendorPhone: sendRes.recipientPhone || phoneToUse,
        },
        messageBody,
        status: 'SENT',
        whatsappMessageId: sendRes.messageId,
      };
    } catch (sendErr: any) {
      return {
        vendorId: group.vendorId,
        vendorName: group.vendorName,
        vendorPhone: phoneToUse,
        items: group.items,
        createdPoId,
        poNumber,
        poObject,
        messageBody,
        status: 'FAILED',
        errorMessage:
          sendErr?.message ||
          'Failed to dispatch WhatsApp order. Please verify WhatsApp connection and vendor phone number.',
      };
    }
  };

  // Confirm & Send All Orders via WhatsApp handler (only when explicitly confirmed in Preview step)
  const handleConfirmAndSendAllOrders = async () => {
    if (isDispatchingAll || isPlacingOrder) return;
    if (!validateBeforeSubmit()) return;

    setStep('DISPATCH');
    setIsDispatchingAll(true);

    const initialRecords: Record<string, VendorDispatchRecord> = {};
    supplierGroups.forEach((group) => {
      const existing = dispatchRecords[group.vendorId];
      initialRecords[group.vendorId] = {
        vendorId: group.vendorId,
        vendorName: group.vendorName,
        vendorPhone: editingVendorPhone[group.vendorId] ?? group.vendorPhone ?? '',
        items: group.items,
        createdPoId: existing?.createdPoId,
        poNumber: existing?.poNumber,
        poObject: existing?.poObject,
        status: existing?.status === 'SENT' ? 'SENT' : 'SENDING',
        whatsappMessageId: existing?.whatsappMessageId,
      };
    });
    setDispatchRecords(initialRecords);

    for (let i = 0; i < supplierGroups.length; i++) {
      const group = supplierGroups[i];
      const existing = initialRecords[group.vendorId];
      if (existing?.status === 'SENT') continue;

      try {
        const updatedRecord = await executeSingleVendorDispatch(group, i + 1, existing);
        setDispatchRecords((prev) => ({
          ...prev,
          [group.vendorId]: updatedRecord,
        }));
      } catch (createErr: any) {
        setDispatchRecords((prev) => ({
          ...prev,
          [group.vendorId]: {
            vendorId: group.vendorId,
            vendorName: group.vendorName,
            vendorPhone: editingVendorPhone[group.vendorId] ?? group.vendorPhone ?? '',
            items: group.items,
            status: 'FAILED',
            errorMessage:
              createErr?.message || 'Failed to create Purchase Order in Firestore.',
          },
        }));
      }
    }

    setIsDispatchingAll(false);
  };

  // Retry a single failed vendor order without duplicating successful orders or creating a second PO
  const handleRetryVendorOrder = async (vendorId: string) => {
    const group = supplierGroups.find((g) => g.vendorId === vendorId);
    const existing = dispatchRecords[vendorId];
    if (!group || !existing || existing.status === 'SENDING' || existing.status === 'SENT') {
      return;
    }

    setDispatchRecords((prev) => ({
      ...prev,
      [vendorId]: {
        ...prev[vendorId],
        status: 'SENDING',
        errorMessage: undefined,
      },
    }));

    try {
      const updatedRecord = await executeSingleVendorDispatch(group, 1, existing);
      setDispatchRecords((prev) => ({
        ...prev,
        [vendorId]: updatedRecord,
      }));
    } catch (err: any) {
      setDispatchRecords((prev) => ({
        ...prev,
        [vendorId]: {
          ...prev[vendorId],
          status: 'FAILED',
          errorMessage: err?.message || 'Retry failed.',
        },
      }));
    }
  };

  // Save updated vendor phone number and optionally retry
  const handleSaveVendorPhoneInline = async (
    vendorId: string,
    autoRetryAfterSave = false
  ) => {
    const rawPhone = (editingVendorPhone[vendorId] || '').trim();
    const digits = rawPhone.replace(/\D/g, '');
    if (digits.length < 10) {
      setDispatchRecords((prev) =>
        prev[vendorId]
          ? {
              ...prev[vendorId],
              errorMessage: 'Please enter a valid 10-digit WhatsApp mobile number.',
            }
          : prev
      );
      return;
    }

    try {
      setSavingVendorPhoneId(vendorId);
      await updateVendorContact(restaurantId, vendorId, rawPhone, userUid, userName);
      if (autoRetryAfterSave) {
        await handleRetryVendorOrder(vendorId);
      }
    } catch (err: any) {
      console.error('Failed to save vendor phone:', err);
    } finally {
      setSavingVendorPhoneId(null);
    }
  };

  // Manual WhatsApp fallback for a specific vendor PO if official Cloud API is not configured
  const handleOpenManualWhatsAppForVendor = async (record: VendorDispatchRecord) => {
    if (!record.createdPoId || !record.messageBody) return;
    const rawPhone = (editingVendorPhone[record.vendorId] ?? record.vendorPhone ?? '').trim();
    const cleanDigits = rawPhone.replace(/\D/g, '');
    const normalizedDigits = cleanDigits.length === 10 ? `91${cleanDigits}` : cleanDigits;
    const encoded = encodeURIComponent(record.messageBody);
    const waUrl = normalizedDigits
      ? `https://wa.me/${normalizedDigits}?text=${encoded}`
      : `https://wa.me/?text=${encoded}`;
    window.open(waUrl, '_blank', 'noopener,noreferrer');

    try {
      await updatePurchaseOrderStatus(
        restaurantId,
        record.createdPoId,
        'SENT',
        userUid,
        userName,
        {
          vendorPhone: rawPhone,
          whatsappSessionInfo: 'Order opened via WhatsApp Web / App',
        }
      );
      setDispatchRecords((prev) => ({
        ...prev,
        [record.vendorId]: {
          ...prev[record.vendorId],
          status: 'SENT',
          errorMessage: undefined,
        },
      }));
      onOrderSentOrUpdated?.();
    } catch (err) {
      console.warn('Manual WhatsApp status update warning:', err);
    }
  };

  if (!isOpen) return null;

  const dispatchRecordsList = supplierGroups
    .map((g) => dispatchRecords[g.vendorId])
    .filter(Boolean);
  const sentOrdersCount = dispatchRecordsList.filter((r) => r.status === 'SENT').length;
  const failedOrdersCount = dispatchRecordsList.filter((r) => r.status === 'FAILED').length;

  const placeOrderButtonLabel = isPlacingOrder
    ? 'Creating Order...'
    : supplierGroups.length > 1
      ? `Place ${supplierGroups.length} Purchase Orders`
      : 'Place Purchase Order';

  const workspaceContent = (
    <div
      id="smart-supplier-po-workspace"
      className="fixed inset-0 z-[80] max-h-dvh w-full bg-stone-50 flex flex-col overflow-hidden"
      role="dialog"
      aria-modal="true"
      aria-labelledby="smart-po-workspace-title"
    >
      {/* ================================================================= */}
      {/* STICKY TOP WORKSPACE HEADER (SAFE-AREA AWARE)                     */}
      {/* ================================================================= */}
      <header className="shrink-0 bg-white border-b border-stone-200 pt-[env(safe-area-inset-top)] shadow-2xs">
        <div className="max-w-7xl mx-auto px-3 sm:px-6 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            {step === 'PREVIEW' ? (
              <button
                type="button"
                disabled={isDispatchingAll || isPlacingOrder}
                onClick={() => setStep('BUILD')}
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg border border-stone-200 text-stone-700 hover:bg-stone-100 transition-colors shrink-0 disabled:opacity-50"
                aria-label="Back to item selection"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            ) : (
              <button
                type="button"
                disabled={isDispatchingAll || isPlacingOrder}
                onClick={onClose}
                className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg border border-stone-200 text-stone-700 hover:bg-stone-100 transition-colors shrink-0 disabled:opacity-50"
                aria-label="Back to Purchase Orders"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
            )}
            <div className="min-w-0">
              <h2
                id="smart-po-workspace-title"
                className="text-sm sm:text-base font-bold text-stone-900 truncate"
              >
                {step === 'BUILD'
                  ? 'Create Supplier Purchase Order'
                  : step === 'PREVIEW'
                    ? `${supplierGroups.length} ${
                        supplierGroups.length === 1 ? 'Supplier Order' : 'Supplier Orders'
                      } Ready`
                    : 'Supplier Order Dispatch Status'}
              </h2>
              <p className="text-[11px] text-stone-500 truncate">
                {step === 'BUILD'
                  ? 'Select vendor, add inventory items with quantities, and place supplier POs'
                  : step === 'PREVIEW'
                    ? 'Review supplier-wise orders and optional WhatsApp message preview'
                    : 'Purchase Order creation and WhatsApp dispatch status per supplier'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              id="close-smart-po-workspace-btn"
              type="button"
              disabled={isDispatchingAll || isPlacingOrder}
              onClick={onClose}
              className="min-h-[40px] px-3 py-1.5 rounded-lg border border-stone-200 hover:bg-stone-100 text-stone-700 text-xs font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <X className="w-4 h-4" />
              <span>{step === 'DISPATCH' ? 'Done' : 'Close'}</span>
            </button>
          </div>
        </div>
      </header>

      {/* ================================================================= */}
      {/* SCROLLABLE MAIN WORKSPACE BODY (min-h-0 CRITICAL FOR MOBILE FLEX) */}
      {/* ================================================================= */}
      <div
        ref={workspaceBodyRef}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain"
      >
        <div className="max-w-7xl mx-auto w-full px-3 sm:px-6 pt-4 pb-8 sm:py-6 space-y-4 sm:space-y-5">
          {/* Validation / Error Banner */}
          {validationError && (
            <div
              id="po-workspace-validation-error"
              role="alert"
              className="rounded-xl bg-rose-50 border border-rose-200 p-3.5 sm:p-4 flex items-start justify-between gap-3 text-xs text-rose-900"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="font-bold">Action Required</p>
                  <p className="text-rose-800 leading-relaxed">{validationError}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setValidationError(null)}
                className="p-1.5 rounded-lg hover:bg-rose-100 text-rose-700 shrink-0"
                aria-label="Dismiss error"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* ============================================================= */}
          {/* STEP 1: BUILD — VENDOR SELECTION, ITEM SEARCH & GROUPING      */}
          {/* ============================================================= */}
          {step === 'BUILD' && (
            <>
              {/* 1. PROMINENT SEARCHABLE SELECT VENDOR CONTROL */}
              <section
                ref={vendorDropdownRef}
                aria-label="Select Vendor"
                className="bg-white rounded-xl border border-stone-200 p-4 sm:p-5 space-y-3 relative"
              >
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
                  <div>
                    <label
                      htmlFor="po-vendor-select-trigger"
                      className="block text-xs sm:text-sm font-bold text-stone-900"
                    >
                      Select Vendor
                    </label>
                    <p className="text-[11px] text-stone-500">
                      Choose a supplier manually or let items use their Primary Vendor for multi-vendor grouping.
                    </p>
                  </div>

                  {selectedVendorObj && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedVendorId('');
                        setVendorSearchQuery('');
                      }}
                      className="self-start sm:self-auto text-xs font-semibold text-stone-500 hover:text-stone-900 underline underline-offset-2 whitespace-nowrap"
                    >
                      Reset to Auto
                    </button>
                  )}
                </div>

                {/* Dropdown Trigger Button */}
                <button
                  id="po-vendor-select-trigger"
                  type="button"
                  onClick={() => {
                    setIsVendorDropdownOpen((open) => {
                      const next = !open;
                      if (next) {
                        setTimeout(() => vendorSearchInputRef.current?.focus(), 40);
                      }
                      return next;
                    });
                  }}
                  aria-expanded={isVendorDropdownOpen}
                  aria-haspopup="listbox"
                  className={`w-full min-h-[48px] px-3.5 py-2.5 rounded-xl border text-left flex items-center justify-between gap-3 transition-colors ${
                    isVendorDropdownOpen
                      ? 'border-amber-600 bg-white ring-2 ring-amber-500/15'
                      : 'border-stone-300 bg-stone-50/70 hover:bg-white'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <Building2
                      className={`w-4 h-4 shrink-0 ${
                        selectedVendorObj ? 'text-amber-700' : 'text-stone-400'
                      }`}
                    />
                    <div className="min-w-0 flex-1">
                      {selectedVendorObj ? (
                        <>
                          <p className="text-sm font-bold text-stone-900 truncate">
                            {selectedVendorObj.name}
                          </p>
                          <p className="text-[11px] text-stone-500 truncate">
                            {getVendorContactLine(selectedVendorObj)}
                          </p>
                        </>
                      ) : suggestedPrimaryVendors.length === 1 ? (
                        <>
                          <p className="text-sm font-semibold text-stone-800 truncate">
                            Suggested: {suggestedPrimaryVendors[0].name}
                          </p>
                          <p className="text-[11px] text-stone-500 truncate">
                            Auto-selected from item Primary Vendor · Tap to choose a different vendor
                          </p>
                        </>
                      ) : suggestedPrimaryVendors.length > 1 ? (
                        <>
                          <p className="text-sm font-semibold text-stone-800 truncate">
                            Auto-Grouped ({suggestedPrimaryVendors.length} Primary Vendors)
                          </p>
                          <p className="text-[11px] text-stone-500 truncate">
                            {suggestedPrimaryVendors.map((v) => v.name).join(', ')} · Tap to select a default vendor
                          </p>
                        </>
                      ) : (
                        <>
                          <p className="text-sm font-medium text-stone-600 truncate">
                            Select Vendor (or use Item Primary Vendor)
                          </p>
                          <p className="text-[11px] text-stone-400 truncate">
                            {sortedVendors.length}{' '}
                            {sortedVendors.length === 1 ? 'supplier' : 'suppliers'} available in your database
                          </p>
                        </>
                      )}
                    </div>
                  </div>
                  <ChevronDown
                    className={`w-4 h-4 text-stone-500 shrink-0 transition-transform ${
                      isVendorDropdownOpen ? 'rotate-180' : ''
                    }`}
                  />
                </button>

                {/* Searchable Vendor Dropdown Panel */}
                {isVendorDropdownOpen && (
                  <div
                    id="po-vendor-dropdown-list"
                    role="listbox"
                    className="mt-1 bg-white rounded-xl border border-stone-200 shadow-lg overflow-hidden z-30"
                  >
                    <div className="p-2.5 border-b border-stone-100 bg-stone-50/70">
                      <div className="relative">
                        <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          ref={vendorSearchInputRef}
                          id="po-vendor-search-input"
                          type="text"
                          autoComplete="off"
                          placeholder="Search vendors by name or phone..."
                          value={vendorSearchQuery}
                          onChange={(e) => setVendorSearchQuery(e.target.value)}
                          className="w-full min-h-[42px] pl-9 pr-9 py-2 text-sm border border-stone-300 rounded-lg bg-white text-stone-900 placeholder:text-stone-400 focus:outline-none focus:border-amber-600"
                        />
                        {vendorSearchQuery && (
                          <button
                            type="button"
                            onClick={() => {
                              setVendorSearchQuery('');
                              vendorSearchInputRef.current?.focus();
                            }}
                            className="min-h-[36px] min-w-[36px] flex items-center justify-center absolute right-1 top-1/2 -translate-y-1/2 text-stone-400 hover:text-stone-700"
                            aria-label="Clear vendor search"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="max-h-64 overflow-y-auto divide-y divide-stone-100">
                      {/* Auto / Primary Vendor mode option */}
                      {!vendorSearchQuery.trim() && (
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedVendorId('');
                            setIsVendorDropdownOpen(false);
                          }}
                          className={`w-full text-left px-3.5 py-3 flex items-center justify-between gap-3 min-h-[48px] transition-colors ${
                            !selectedVendorId ? 'bg-amber-50/70' : 'hover:bg-stone-50'
                          }`}
                        >
                          <div className="min-w-0">
                            <p className="text-xs sm:text-sm font-semibold text-stone-800">
                              Auto — Use each item&apos;s Primary Vendor
                            </p>
                            <p className="text-[11px] text-stone-500">
                              Best for multi-vendor orders with automatic supplier-wise grouping
                            </p>
                          </div>
                          {!selectedVendorId && (
                            <Check className="w-4 h-4 text-amber-700 shrink-0" />
                          )}
                        </button>
                      )}

                      {filteredVendors.length === 0 ? (
                        <div className="p-5 text-center text-xs text-stone-500">
                          {sortedVendors.length === 0
                            ? 'No vendors found in your database. Add a vendor in the Vendors section first.'
                            : `No vendors matching "${vendorSearchQuery}".`}
                        </div>
                      ) : (
                        filteredVendors.map((vendor) => {
                          const isSelected = selectedVendorId === vendor.id;
                          const isSuggestedPrimary = suggestedPrimaryVendors.some(
                            (sv) => sv.id === vendor.id
                          );
                          const phone = (vendor.phone || vendor.mobile || '').trim();
                          return (
                            <button
                              key={vendor.id}
                              id={`po-vendor-option-${vendor.id}`}
                              type="button"
                              onClick={() => {
                                setSelectedVendorId(vendor.id);
                                setIsVendorDropdownOpen(false);
                                setValidationError(null);
                              }}
                              className={`w-full text-left px-3.5 py-3 flex items-center justify-between gap-3 min-h-[52px] transition-colors ${
                                isSelected ? 'bg-amber-50/70' : 'hover:bg-stone-50'
                              }`}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-xs sm:text-sm font-bold text-stone-900 truncate">
                                    {vendor.name}
                                  </span>
                                  {isSuggestedPrimary && (
                                    <span className="text-[11px] font-semibold text-amber-700">
                                      · Primary Vendor
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-2 mt-0.5 text-[11px] text-stone-500 flex-wrap">
                                  {phone ? (
                                    <span className="inline-flex items-center gap-1 font-mono tabular-nums text-stone-600">
                                      <Phone className="w-3 h-3 text-stone-400" />
                                      {phone}
                                    </span>
                                  ) : (
                                    <span>No phone saved</span>
                                  )}
                                  {vendor.contactPerson?.trim() && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span className="inline-flex items-center gap-1">
                                        <User className="w-3 h-3 text-stone-400" />
                                        {vendor.contactPerson}
                                      </span>
                                    </>
                                  )}
                                </div>
                              </div>

                              {isSelected && (
                                <Check className="w-4 h-4 text-amber-700 shrink-0" />
                              )}
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>
                )}

                {/* Contextual helper when a top vendor is selected AND some items belong to other primary vendors */}
                {selectedVendorObj && itemsAssignedToOtherVendorsCount > 0 && (
                  <div className="rounded-lg bg-stone-50 border border-stone-200 px-3 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                    <p className="text-stone-700 leading-relaxed">
                      <strong>{selectedVendorObj.name}</strong> is set as default for items without a Primary Vendor.{' '}
                      {itemsAssignedToOtherVendorsCount}{' '}
                      {itemsAssignedToOtherVendorsCount === 1 ? 'item uses' : 'items use'} another Primary Vendor.
                    </p>
                    <button
                      id="po-apply-vendor-all-btn"
                      type="button"
                      onClick={handleApplyTopVendorToAllItems}
                      className="min-h-[38px] px-3 py-1.5 rounded-lg bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
                    >
                      Apply {selectedVendorObj.name} to All Items
                    </button>
                  </div>
                )}
              </section>

              {/* 2. SEARCH & ADD INVENTORY ITEMS */}
              <section
                ref={searchContainerRef}
                className="bg-white rounded-xl border border-stone-200 p-4 sm:p-5 relative"
              >
                <label
                  htmlFor="po-item-search-input"
                  className="block text-xs sm:text-sm font-bold text-stone-900 mb-2"
                >
                  Search &amp; Add Inventory Items
                </label>

                <div className="relative">
                  <Search className="w-4 h-4 text-stone-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    ref={searchInputRef}
                    id="po-item-search-input"
                    type="text"
                    autoComplete="off"
                    placeholder="Search Inventory Items (e.g. Rice, Oil, Onion)..."
                    value={searchQuery}
                    onFocus={() => setIsSearchFocused(true)}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setIsSearchFocused(true);
                    }}
                    className="w-full min-h-[46px] pl-10 pr-10 py-2.5 text-sm border border-stone-300 rounded-xl bg-stone-50/60 focus:bg-white focus:outline-none focus:border-amber-600 text-stone-900 placeholder:text-stone-400 transition-colors"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchQuery('');
                        searchInputRef.current?.focus();
                      }}
                      className="min-h-[40px] min-w-[40px] flex items-center justify-center absolute right-1 top-1/2 -translate-y-1/2 text-stone-400 hover:text-stone-700"
                      aria-label="Clear search"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>

                {/* Fast Autocomplete Suggestions Dropdown */}
                {isSearchFocused && (
                  <div
                    id="po-item-search-suggestions"
                    className="mt-2 bg-white rounded-xl border border-stone-200 shadow-lg max-h-72 overflow-y-auto divide-y divide-stone-100 z-30"
                  >
                    {searchResults.length === 0 ? (
                      <div className="p-4 text-center text-xs text-stone-400">
                        No matching inventory items found for &ldquo;{searchQuery}&rdquo;.
                      </div>
                    ) : (
                      searchResults.map((item) => {
                        const isAlreadySelected = selectedItemIdsSet.has(item.id);
                        const vInfo = resolveEffectiveVendor(item);
                        return (
                          <button
                            key={item.id}
                            id={`po-search-option-${item.id}`}
                            type="button"
                            onClick={() => handleSelectItemFromSearch(item)}
                            className={`w-full text-left px-3.5 sm:px-4 py-3 flex items-center justify-between gap-3 transition-colors min-h-[54px] ${
                              isAlreadySelected
                                ? 'bg-amber-50/50 hover:bg-amber-50'
                                : 'hover:bg-stone-50'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="text-xs sm:text-sm font-bold text-stone-900 truncate">
                                  {item.name}
                                </span>
                                <span className="text-xs text-stone-500">· {item.unit}</span>
                                <span className="text-[11px] text-stone-400">· {item.category}</span>
                              </div>
                              <div className="flex items-center gap-2 mt-0.5 text-[11px] text-stone-500 flex-wrap">
                                {vInfo.hasValidVendor ? (
                                  <span>
                                    Vendor: <strong className="text-stone-700">{vInfo.vendorName}</strong>
                                    {vInfo.source === 'selected' ? ' (Selected)' : ''}
                                  </span>
                                ) : (
                                  <span className="text-amber-700 font-semibold">
                                    No Primary Vendor — assign after adding
                                  </span>
                                )}
                                <span aria-hidden="true">·</span>
                                <span className="font-mono tabular-nums">
                                  Stock: {item.currentStock} {item.unit}
                                </span>
                              </div>
                            </div>

                            <div className="shrink-0">
                              {isAlreadySelected ? (
                                <span className="text-xs font-semibold text-amber-700 whitespace-nowrap">
                                  Added
                                </span>
                              ) : (
                                <span className="text-xs font-semibold text-stone-900 whitespace-nowrap">
                                  + Add
                                </span>
                              )}
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </section>

              {/* 3. SELECTED ORDER ITEMS (WITH PER-ITEM VENDOR, RATE, GST & DISCOUNT) */}
              <section className="bg-white rounded-xl border border-stone-200 overflow-hidden">
                <div className="px-4 sm:px-5 py-3.5 border-b border-stone-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  <div>
                    <h3 className="text-xs sm:text-sm font-bold text-stone-900">
                      Selected Order Items ({syncedSelectedItems.length})
                    </h3>
                    <p className="text-[11px] text-stone-500">
                      Enter quantities, estimated rates, and item-wise GST or Discount. WhatsApp POs remain price-free.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <SupplyTypeSelector
                      value={supplyType}
                      onChange={setSupplyType}
                      compact
                      idPrefix="create-po-supply"
                    />
                    {syncedSelectedItems.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedItems([])}
                        className="min-h-[34px] px-2.5 text-xs font-semibold text-stone-500 hover:text-rose-600 transition-colors whitespace-nowrap"
                      >
                        Clear All
                      </button>
                    )}
                  </div>
                </div>

                {syncedSelectedItems.length === 0 ? (
                  <div className="p-8 sm:p-12 text-center space-y-2">
                    <Package className="w-8 h-8 text-stone-300 mx-auto" />
                    <p className="text-sm font-semibold text-stone-700">
                      No inventory items added yet
                    </p>
                    <p className="text-xs text-stone-500 max-w-md mx-auto">
                      Select a vendor above (optional) and search inventory items to build one or more supplier Purchase Orders.
                    </p>
                  </div>
                ) : (
                  <>
                    {/* Desktop & Tablet Table */}
                    <div className="hidden md:block overflow-x-auto">
                      <table className="w-full text-left text-xs text-stone-700">
                        <thead className="bg-stone-50 border-b border-stone-200 text-[11px] font-bold text-stone-600 uppercase tracking-wider">
                          <tr>
                            <th className="py-3 px-5">Item</th>
                            <th className="py-3 px-3 w-56">Vendor</th>
                            <th className="py-3 px-3 w-36">Order Qty</th>
                            <th className="py-3 px-3 w-36">Est. Rate ({currencySymbol})</th>
                            <th className="py-3 px-3 w-20">Unit</th>
                            <th className="py-3 px-5 text-right w-24">Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-stone-200">
                          {syncedSelectedItems.map((entry) => {
                            const { item, qtyInput, rateInput, vendorOverrideId } = entry;
                            const primaryVendor = resolvePrimaryVendor(item);
                            const effectiveVendor = resolveEffectiveVendor(item, vendorOverrideId);
                            const missingMasterPrimary = !primaryVendor.hasValidVendor;
                            const parsedQty = Number(qtyInput.trim());
                            const validQty = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 0;
                            const parsedRate =
                              rateInput.trim() === '' ? 0 : Number(rateInput.trim());
                            const validRate =
                              Number.isFinite(parsedRate) && parsedRate >= 0
                                ? parsedRate
                                : getItemDefaultRate(item);
                            const lineComputed = computePurchaseLineTaxDiscount({
                              quantity: validQty,
                              rate: validRate,
                              supplyType,
                              discountEnabled: entry.discountEnabled,
                              discountType: entry.discountType,
                              discountValue: entry.discountValue,
                              gstEnabled: entry.gstEnabled,
                              gstPercent: entry.gstPercent,
                              hsnSac: entry.hsnSac,
                            });

                            return (
                              <React.Fragment key={item.id}>
                                <tr className="hover:bg-stone-50/70 transition-colors">
                                  <td className="py-3 px-5">
                                    <p className="font-bold text-stone-900 text-sm">{item.name}</p>
                                    <p className="text-[11px] text-stone-500 mt-0.5 font-mono tabular-nums">
                                      Available Stock: {item.currentStock} {item.unit}
                                    </p>
                                  </td>
                                  <td className="py-3 px-3">
                                    <div className="space-y-1">
                                      <select
                                        id={`po-item-vendor-select-${item.id}`}
                                        aria-label={`Vendor for ${item.name}`}
                                        value={effectiveVendor.vendorId}
                                        onChange={(e) =>
                                          handleItemVendorChange(item.id, e.target.value)
                                        }
                                        className={`w-full min-h-[38px] px-2.5 py-1.5 text-xs font-semibold rounded-lg border bg-white focus:outline-none focus:border-amber-600 ${
                                          effectiveVendor.hasValidVendor
                                            ? 'border-stone-300 text-stone-900'
                                            : 'border-rose-300 bg-rose-50/50 text-rose-700'
                                        }`}
                                      >
                                        {!effectiveVendor.hasValidVendor && (
                                          <option value="">Select Vendor...</option>
                                        )}
                                        {sortedVendors.map((v) => (
                                          <option key={v.id} value={v.id}>
                                            {v.name}
                                            {primaryVendor.vendorId === v.id ? ' (Primary)' : ''}
                                          </option>
                                        ))}
                                      </select>
                                      {missingMasterPrimary && effectiveVendor.hasValidVendor && (
                                        <button
                                          type="button"
                                          disabled={savingItemVendorId === item.id}
                                          onClick={() =>
                                            handleSaveAsPrimaryVendor(item.id, effectiveVendor.vendorId)
                                          }
                                          className="text-[11px] font-medium text-amber-700 hover:text-amber-900 underline underline-offset-2 disabled:opacity-50"
                                        >
                                          {savingItemVendorId === item.id
                                            ? 'Saving...'
                                            : 'Save as item Primary Vendor'}
                                        </button>
                                      )}
                                    </div>
                                  </td>
                                  <td className="py-3 px-3">
                                    <input
                                      ref={(el) => {
                                        qtyInputRefs.current[item.id] = el;
                                      }}
                                      id={`po-qty-input-${item.id}`}
                                      type="number"
                                      inputMode="decimal"
                                      min="0.01"
                                      step="any"
                                      placeholder="Enter qty"
                                      value={qtyInput}
                                      onChange={(e) => handleQtyChange(item.id, e.target.value)}
                                      className="w-32 min-h-[38px] px-2.5 py-1.5 text-sm font-mono tabular-nums font-bold text-stone-900 border border-stone-300 rounded-lg bg-white focus:outline-none focus:border-amber-600 placeholder:font-sans placeholder:font-normal placeholder:text-stone-400"
                                    />
                                  </td>
                                  <td className="py-3 px-3">
                                    <input
                                      id={`po-rate-input-${item.id}`}
                                      type="number"
                                      inputMode="decimal"
                                      min="0"
                                      step="any"
                                      placeholder="0.00"
                                      value={rateInput}
                                      onChange={(e) => handleRateChange(item.id, e.target.value)}
                                      className="w-32 min-h-[38px] px-2.5 py-1.5 text-sm font-mono tabular-nums font-semibold text-stone-900 border border-stone-300 rounded-lg bg-white focus:outline-none focus:border-amber-600 placeholder:font-sans placeholder:font-normal placeholder:text-stone-400"
                                    />
                                  </td>
                                  <td className="py-3 px-3 font-semibold text-stone-700">
                                    {item.unit}
                                  </td>
                                  <td className="py-3 px-5 text-right">
                                    <button
                                      id={`po-remove-item-${item.id}`}
                                      type="button"
                                      onClick={() => handleRemoveItem(item.id)}
                                      className="min-h-[36px] px-2.5 py-1.5 rounded-lg text-rose-600 hover:bg-rose-50 font-semibold inline-flex items-center gap-1 transition-colors"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                      <span>Remove</span>
                                    </button>
                                  </td>
                                </tr>
                                <tr className="bg-stone-50/40">
                                  <td colSpan={6} className="px-5 pb-3 pt-1">
                                    <ItemTaxDiscountControls
                                      idPrefix={`po-item-${item.id}`}
                                      currencySymbol={currencySymbol}
                                      supplyType={supplyType}
                                      values={{
                                        discountEnabled: entry.discountEnabled,
                                        discountType: entry.discountType,
                                        discountValue: entry.discountValue,
                                        gstEnabled: entry.gstEnabled,
                                        gstPercent: entry.gstPercent,
                                        hsnSac: entry.hsnSac,
                                      }}
                                      computed={lineComputed}
                                      onChange={(patch) =>
                                        handleItemTaxDiscountChange(item.id, patch)
                                      }
                                    />
                                  </td>
                                </tr>
                              </React.Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {/* Mobile Touch-Friendly Stacked Item Cards */}
                    <div className="md:hidden divide-y divide-stone-200">
                      {syncedSelectedItems.map((entry) => {
                        const { item, qtyInput, rateInput, vendorOverrideId } = entry;
                        const primaryVendor = resolvePrimaryVendor(item);
                        const effectiveVendor = resolveEffectiveVendor(item, vendorOverrideId);
                        const missingMasterPrimary = !primaryVendor.hasValidVendor;
                        const parsedQty = Number(qtyInput.trim());
                        const validQty = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 0;
                        const parsedRate =
                          rateInput.trim() === '' ? 0 : Number(rateInput.trim());
                        const validRate =
                          Number.isFinite(parsedRate) && parsedRate >= 0
                            ? parsedRate
                            : getItemDefaultRate(item);
                        const lineComputed = computePurchaseLineTaxDiscount({
                          quantity: validQty,
                          rate: validRate,
                          supplyType,
                          discountEnabled: entry.discountEnabled,
                          discountType: entry.discountType,
                          discountValue: entry.discountValue,
                          gstEnabled: entry.gstEnabled,
                          gstPercent: entry.gstPercent,
                          hsnSac: entry.hsnSac,
                        });

                        return (
                          <div key={item.id} className="p-4 space-y-3">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <h4 className="text-sm font-bold text-stone-900">{item.name}</h4>
                                <p className="text-xs text-stone-500 font-mono tabular-nums mt-0.5">
                                  Available Stock: {item.currentStock} {item.unit}
                                </p>
                              </div>

                              <button
                                type="button"
                                onClick={() => handleRemoveItem(item.id)}
                                className="min-h-[44px] px-3 py-2 rounded-lg text-xs font-semibold text-rose-600 hover:bg-rose-50 flex items-center gap-1 shrink-0"
                              >
                                <Trash2 className="w-4 h-4" />
                                <span>Remove</span>
                              </button>
                            </div>

                            {/* Per-item Vendor Selector on Mobile */}
                            <div className="space-y-1">
                              <label
                                htmlFor={`mobile-po-item-vendor-${item.id}`}
                                className="block text-[11px] font-semibold text-stone-600"
                              >
                                Supplier / Vendor
                              </label>
                              <select
                                id={`mobile-po-item-vendor-${item.id}`}
                                value={effectiveVendor.vendorId}
                                onChange={(e) => handleItemVendorChange(item.id, e.target.value)}
                                className={`w-full min-h-[44px] px-3 py-2 text-sm font-semibold rounded-xl border bg-white focus:outline-none focus:border-amber-600 ${
                                  effectiveVendor.hasValidVendor
                                    ? 'border-stone-300 text-stone-900'
                                    : 'border-rose-300 bg-rose-50/50 text-rose-700'
                                }`}
                              >
                                {!effectiveVendor.hasValidVendor && (
                                  <option value="">Select Vendor...</option>
                                )}
                                {sortedVendors.map((v) => (
                                  <option key={v.id} value={v.id}>
                                    {v.name}
                                    {primaryVendor.vendorId === v.id ? ' (Primary)' : ''}
                                  </option>
                                ))}
                              </select>
                              {missingMasterPrimary && effectiveVendor.hasValidVendor && (
                                <button
                                  type="button"
                                  disabled={savingItemVendorId === item.id}
                                  onClick={() =>
                                    handleSaveAsPrimaryVendor(item.id, effectiveVendor.vendorId)
                                  }
                                  className="text-[11px] font-medium text-amber-700 underline underline-offset-2 disabled:opacity-50"
                                >
                                  {savingItemVendorId === item.id
                                    ? 'Saving...'
                                    : 'Save as default Primary Vendor'}
                                </button>
                              )}
                            </div>

                            {/* Quantity & Est. Rate Inputs on Mobile */}
                            <div className="grid grid-cols-2 gap-2.5">
                              <div>
                                <label
                                  htmlFor={`mobile-po-qty-input-${item.id}`}
                                  className="block text-[11px] font-semibold text-stone-600 mb-1"
                                >
                                  Order Qty ({item.unit})
                                </label>
                                <input
                                  ref={(el) => {
                                    mobileQtyInputRefs.current[item.id] = el;
                                  }}
                                  id={`mobile-po-qty-input-${item.id}`}
                                  type="number"
                                  inputMode="decimal"
                                  min="0.01"
                                  step="any"
                                  placeholder="Enter qty"
                                  value={qtyInput}
                                  onChange={(e) => handleQtyChange(item.id, e.target.value)}
                                  className="w-full min-h-[44px] px-3 py-2 text-sm font-mono tabular-nums font-bold text-stone-900 border border-stone-300 rounded-xl bg-white focus:outline-none focus:border-amber-600 placeholder:font-sans placeholder:font-normal placeholder:text-stone-400"
                                />
                              </div>
                              <div>
                                <label
                                  htmlFor={`mobile-po-rate-input-${item.id}`}
                                  className="block text-[11px] font-semibold text-stone-600 mb-1"
                                >
                                  Est. Rate ({currencySymbol})
                                </label>
                                <input
                                  id={`mobile-po-rate-input-${item.id}`}
                                  type="number"
                                  inputMode="decimal"
                                  min="0"
                                  step="any"
                                  placeholder="0.00"
                                  value={rateInput}
                                  onChange={(e) => handleRateChange(item.id, e.target.value)}
                                  className="w-full min-h-[44px] px-3 py-2 text-sm font-mono tabular-nums font-semibold text-stone-900 border border-stone-300 rounded-xl bg-white focus:outline-none focus:border-amber-600 placeholder:font-sans placeholder:font-normal placeholder:text-stone-400"
                                />
                              </div>
                            </div>

                            {/* Per-item GST & Discount Controls on Mobile */}
                            <ItemTaxDiscountControls
                              idPrefix={`mobile-po-item-${item.id}`}
                              currencySymbol={currencySymbol}
                              supplyType={supplyType}
                              values={{
                                discountEnabled: entry.discountEnabled,
                                discountType: entry.discountType,
                                discountValue: entry.discountValue,
                                gstEnabled: entry.gstEnabled,
                                gstPercent: entry.gstPercent,
                                hsnSac: entry.hsnSac,
                              }}
                              computed={lineComputed}
                              onChange={(patch) =>
                                handleItemTaxDiscountChange(item.id, patch)
                              }
                            />
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}
              </section>

              {/* 3B. ESTIMATED PO SUMMARY WITH GST, DISCOUNT & ROUND OFF */}
              {syncedSelectedItems.length > 0 && (
                <PurchaseTotalsSummaryCard
                  title="Estimated PO Summary"
                  subtitle="Estimated calculation for planning — actual supplier invoice values are confirmed at Receive Order."
                  finalTotalLabel="Estimated PO Amount"
                  totals={overallPoTotals}
                  currencySymbol={currencySymbol}
                  editableRoundOff
                  onRoundOffModeChange={setRoundOffMode}
                  onManualRoundOffChange={setManualRoundOff}
                />
              )}

              {/* 4. AUTOMATIC SUPPLIER-WISE GROUPING (WITH GROUP VENDOR REASSIGNMENT) */}
              {supplierGroups.length > 0 && (
                <section
                  id="po-supplier-grouping-section"
                  className="bg-white rounded-xl border border-stone-200 p-4 sm:p-5 space-y-3.5"
                >
                  <div>
                    <h4 className="text-xs sm:text-sm font-bold text-stone-900">
                      Automatic Supplier-Wise Grouping ({supplierGroups.length}{' '}
                      {supplierGroups.length === 1 ? 'Supplier Order' : 'Supplier Orders'})
                    </h4>
                    <p className="text-[11px] text-stone-500 mt-0.5">
                      STOQO creates one separate Purchase Order per vendor below. You can change a group&apos;s vendor before placing the order.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                    {supplierGroups.map((group, idx) => (
                      <div
                        key={group.vendorId}
                        id={`po-group-card-${group.vendorId}`}
                        className="rounded-xl border border-stone-200 p-3.5 bg-stone-50/70 space-y-3"
                      >
                        <div className="space-y-2 pb-2.5 border-b border-stone-200/80">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-xs font-bold text-stone-900 truncate">
                                PO {idx + 1} — {group.vendorName}
                              </p>
                              <p className="text-[11px] text-stone-500 mt-0.5 font-mono tabular-nums truncate">
                                {group.vendorPhone || 'No phone saved'} · {group.items.length}{' '}
                                {group.items.length === 1 ? 'item' : 'items'}
                              </p>
                            </div>
                            <div className="text-right shrink-0">
                              <p className="text-[10px] font-bold uppercase text-stone-500">
                                Est. PO Amount
                              </p>
                              <p className="text-xs font-bold font-mono tabular-nums text-stone-900">
                                {currencySymbol}
                                {group.totals.finalTotal.toLocaleString('en-IN', {
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                })}
                              </p>
                            </div>
                          </div>

                          {/* Group-level Vendor Switcher */}
                          {sortedVendors.length > 1 && (
                            <div className="flex items-center gap-2">
                              <label
                                htmlFor={`po-group-vendor-select-${group.vendorId}`}
                                className="text-[11px] font-medium text-stone-500 shrink-0"
                              >
                                Vendor:
                              </label>
                              <select
                                id={`po-group-vendor-select-${group.vendorId}`}
                                value={group.vendorId}
                                onChange={(e) =>
                                  handleGroupVendorChange(group.vendorId, e.target.value)
                                }
                                className="flex-1 min-h-[36px] px-2.5 py-1 text-xs font-semibold border border-stone-300 rounded-lg bg-white text-stone-800 focus:outline-none focus:border-amber-600"
                              >
                                {sortedVendors.map((v) => (
                                  <option key={v.id} value={v.id}>
                                    {v.name}
                                  </option>
                                ))}
                              </select>
                            </div>
                          )}
                        </div>

                        <ul className="space-y-1.5 text-xs text-stone-700">
                          {group.items.map((it) => (
                            <li
                              key={it.item.id}
                              className="flex items-center justify-between gap-2 font-mono tabular-nums"
                            >
                              <span className="font-sans text-stone-800 truncate">
                                {it.item.name}
                                {it.gstEnabled && it.gstPercent > 0 && (
                                  <span className="ml-1 text-[10px] font-mono text-teal-700">
                                    ({it.gstPercent}% GST)
                                  </span>
                                )}
                              </span>
                              <span
                                className={`font-semibold shrink-0 ${
                                  it.orderedQty > 0 ? 'text-stone-900' : 'text-amber-700'
                                }`}
                              >
                                {it.orderedQty > 0 ? `${it.orderedQty} ${it.unit}` : `Qty needed`}
                              </span>
                            </li>
                          ))}
                        </ul>

                        {(group.totals.totalDiscount > 0 || group.totals.totalGst > 0) && (
                          <div className="pt-2 border-t border-stone-200/80 flex flex-wrap items-center justify-between gap-1 text-[11px] font-mono text-stone-600">
                            <span>Taxable: {currencySymbol}{group.totals.taxableValue.toFixed(2)}</span>
                            {group.totals.totalDiscount > 0 && (
                              <span className="text-amber-800">
                                Disc: -{currencySymbol}{group.totals.totalDiscount.toFixed(2)}
                              </span>
                            )}
                            {group.totals.totalGst > 0 && (
                              <span className="text-teal-800">
                                GST: {currencySymbol}{group.totals.totalGst.toFixed(2)}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}

          {/* ============================================================= */}
          {/* STEP 2: OPTIONAL WHATSAPP ORDER PREVIEW BEFORE SENDING        */}
          {/* ============================================================= */}
          {step === 'PREVIEW' && (
            <div className="space-y-4">
              <div className="bg-white rounded-xl border border-stone-200 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-bold text-stone-900">
                    {supplierGroups.length}{' '}
                    {supplierGroups.length === 1 ? 'Supplier Order' : 'Supplier Orders'} Ready
                  </h3>
                  <p className="text-xs text-stone-500 mt-0.5">
                    Review each vendor order below. Tap <strong>Place Purchase Order</strong> to save without sending WhatsApp, or <strong>Confirm &amp; Send via WhatsApp</strong> to dispatch immediately.
                  </p>
                </div>
                <span className="text-xs font-semibold text-stone-600 tabular-nums shrink-0">
                  Total Items: {syncedSelectedItems.length}
                </span>
              </div>

              <div className="space-y-3">
                {supplierGroups.map((group, idx) => {
                  const isExpanded = expandedVendorIds[group.vendorId] ?? true;
                  const previewPoNumber = `PO-${idx + 1}`;
                  const previewMessage = formatSupplierWhatsAppOrderMessage({
                    restaurantName,
                    poNumber: previewPoNumber,
                    items: group.items.map((i) => ({
                      itemName: i.item.name,
                      orderedQty: i.orderedQty,
                      unit: i.unit,
                    })),
                  });

                  return (
                    <div
                      key={group.vendorId}
                      id={`preview-supplier-group-${group.vendorId}`}
                      className="bg-white rounded-xl border border-stone-200 overflow-hidden"
                    >
                      <button
                        type="button"
                        onClick={() => toggleExpandVendorGroup(group.vendorId)}
                        className="w-full px-4 sm:px-5 py-4 flex items-center justify-between gap-3 text-left hover:bg-stone-50 transition-colors min-h-[56px]"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          {isExpanded ? (
                            <ChevronDown className="w-4 h-4 text-stone-500 shrink-0" />
                          ) : (
                            <ChevronRight className="w-4 h-4 text-stone-500 shrink-0" />
                          )}
                          <Building2 className="w-4 h-4 text-stone-700 shrink-0" />
                          <div className="min-w-0">
                            <p className="text-sm font-bold text-stone-900 truncate">
                              {group.vendorName}
                            </p>
                            <p className="text-xs text-stone-500">
                              {group.items.length} {group.items.length === 1 ? 'Item' : 'Items'}
                            </p>
                          </div>
                        </div>

                        <div className="text-xs text-stone-500 font-medium shrink-0">
                          {isExpanded ? 'Hide Details' : 'Expand Items'}
                        </div>
                      </button>

                      {isExpanded && (
                        <div className="px-4 sm:px-5 pb-4 pt-2 border-t border-stone-100 space-y-4">
                          <div className="overflow-x-auto">
                            <table className="w-full text-left text-xs text-stone-700">
                              <thead className="text-[11px] font-bold text-stone-500 uppercase border-b border-stone-200">
                                <tr>
                                  <th className="py-2 pr-4">Item</th>
                                  <th className="py-2 px-4 text-right">Qty</th>
                                  <th className="py-2 pl-4">Unit</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-stone-100">
                                {group.items.map((it) => (
                                  <tr key={it.item.id}>
                                    <td className="py-2.5 pr-4 font-semibold text-stone-900">
                                      {it.item.name}
                                    </td>
                                    <td className="py-2.5 px-4 text-right font-mono tabular-nums font-bold text-stone-900">
                                      {it.orderedQty}
                                    </td>
                                    <td className="py-2.5 pl-4 text-stone-600">{it.unit}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>

                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-2 border-t border-stone-100 text-xs">
                            <div className="flex items-center gap-2 text-stone-600">
                              <Phone className="w-3.5 h-3.5 text-stone-400" />
                              <span>Vendor WhatsApp Number:</span>
                            </div>
                            <div className="flex items-center gap-2">
                              <input
                                type="tel"
                                placeholder="Enter 10-digit WhatsApp number"
                                value={editingVendorPhone[group.vendorId] ?? group.vendorPhone ?? ''}
                                onChange={(e) =>
                                  setEditingVendorPhone((prev) => ({
                                    ...prev,
                                    [group.vendorId]: e.target.value,
                                  }))
                                }
                                className="min-h-[40px] px-3 py-1 text-xs font-mono border border-stone-300 rounded-lg bg-white text-stone-900 w-48"
                              />
                              {(editingVendorPhone[group.vendorId] ?? '') !==
                                (group.vendorPhone ?? '') && (
                                <button
                                  type="button"
                                  disabled={savingVendorPhoneId === group.vendorId}
                                  onClick={() => handleSaveVendorPhoneInline(group.vendorId, false)}
                                  className="min-h-[40px] px-3 py-1 bg-stone-900 text-white rounded-lg text-xs font-semibold"
                                >
                                  {savingVendorPhoneId === group.vendorId ? 'Saving...' : 'Save'}
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="bg-stone-900 text-emerald-400 rounded-xl p-3.5 font-mono text-[11px] whitespace-pre overflow-x-auto leading-relaxed">
                            {previewMessage}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* ============================================================= */}
          {/* STEP 3: PER-VENDOR WHATSAPP SENDING STATUS & RETRY            */}
          {/* ============================================================= */}
          {step === 'DISPATCH' && (
            <div className="space-y-4">
              <div className="bg-white rounded-xl border border-stone-200 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-bold text-stone-900">
                    Supplier Order Dispatch Results
                  </h3>
                  <p className="text-xs text-stone-500 mt-0.5">
                    Each supplier Purchase Order is created separately and sent only its own items via WhatsApp.
                  </p>
                </div>
                <div className="flex items-center gap-3 text-xs font-semibold tabular-nums">
                  <span className="text-emerald-700">Sent: {sentOrdersCount}</span>
                  <span aria-hidden="true">·</span>
                  <span className="text-rose-700">Failed: {failedOrdersCount}</span>
                </div>
              </div>

              <div className="space-y-3">
                {supplierGroups.map((group) => {
                  const rec = dispatchRecords[group.vendorId];
                  const status = rec?.status || 'IDLE';

                  return (
                    <div
                      key={group.vendorId}
                      id={`dispatch-vendor-card-${group.vendorId}`}
                      className="bg-white rounded-xl border border-stone-200 p-4 sm:p-5 space-y-3"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-bold text-stone-900">
                              {group.vendorName} —{' '}
                              <span
                                className={
                                  status === 'SENT'
                                    ? 'text-emerald-700'
                                    : status === 'FAILED'
                                      ? 'text-rose-600'
                                      : 'text-amber-700'
                                }
                              >
                                {status}
                              </span>
                            </span>
                            {rec?.poNumber && (
                              <span className="text-xs font-mono text-stone-500">
                                ({rec.poNumber})
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-stone-500 mt-0.5">
                            {group.items
                              .map((it) => `${it.item.name} (${it.orderedQty} ${it.unit})`)
                              .join(', ')}
                          </p>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {status === 'SENDING' && (
                            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700">
                              <RefreshCw className="w-4 h-4 animate-spin" />
                              Sending...
                            </span>
                          )}
                          {status === 'SENT' && (
                            <span className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-700">
                              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                              SENT
                            </span>
                          )}
                          {status === 'FAILED' && (
                            <span className="inline-flex items-center gap-1.5 text-xs font-bold text-rose-600">
                              <AlertTriangle className="w-4 h-4 text-rose-600" />
                              FAILED
                            </span>
                          )}
                        </div>
                      </div>

                      {status === 'FAILED' && rec && (
                        <div className="rounded-xl bg-rose-50 border border-rose-200 p-3.5 space-y-3 text-xs text-rose-900">
                          <p className="font-medium">
                            {rec.errorMessage || 'WhatsApp dispatch failed for this supplier.'}
                          </p>

                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <input
                                type="tel"
                                placeholder="Vendor WhatsApp phone"
                                value={editingVendorPhone[group.vendorId] ?? rec.vendorPhone ?? ''}
                                onChange={(e) =>
                                  setEditingVendorPhone((prev) => ({
                                    ...prev,
                                    [group.vendorId]: e.target.value,
                                  }))
                                }
                                className="min-h-[40px] px-3 py-1 text-xs font-mono border border-rose-300 rounded-lg bg-white text-stone-900 w-48"
                              />
                              <button
                                type="button"
                                disabled={savingVendorPhoneId === group.vendorId}
                                onClick={() => handleSaveVendorPhoneInline(group.vendorId, true)}
                                className="min-h-[40px] px-3 py-1.5 rounded-lg bg-stone-900 hover:bg-stone-800 text-white font-semibold"
                              >
                                {savingVendorPhoneId === group.vendorId
                                  ? 'Saving...'
                                  : 'Save Phone & Retry'}
                              </button>
                            </div>

                            <div className="flex items-center gap-2 flex-wrap">
                              {rec.createdPoId && rec.messageBody && (
                                <button
                                  type="button"
                                  onClick={() => handleOpenManualWhatsAppForVendor(rec)}
                                  className="min-h-[40px] px-3 py-1.5 rounded-lg border border-stone-300 bg-white hover:bg-stone-50 text-stone-700 font-semibold inline-flex items-center gap-1.5"
                                >
                                  <MessageSquare className="w-3.5 h-3.5 text-emerald-600" />
                                  <span>Open in WhatsApp</span>
                                  <ExternalLink className="w-3 h-3" />
                                </button>
                              )}
                              <button
                                id={`retry-vendor-po-${group.vendorId}`}
                                type="button"
                                onClick={() => handleRetryVendorOrder(group.vendorId)}
                                className="min-h-[40px] px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-bold inline-flex items-center gap-1.5"
                              >
                                <RefreshCw className="w-3.5 h-3.5" />
                                <span>Retry WhatsApp Send</span>
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ================================================================= */}
      {/* PINNED MOBILE-SAFE BOTTOM ACTION BAR                              */}
      {/* ================================================================= */}
      <footer
        id="po-workspace-bottom-bar"
        className="shrink-0 relative z-20 bg-white border-t border-stone-200 px-3 sm:px-6 pt-2.5 pb-[calc(0.75rem+env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgba(13,33,73,0.08)]"
      >
        <div className="max-w-7xl mx-auto w-full flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2 sm:gap-3">
          {/* Compact Order Counter Summary */}
          <div
            id="po-bottom-summary"
            className="text-xs text-stone-600 flex items-center justify-between sm:justify-start gap-2 tabular-nums"
          >
            <div className="flex items-center gap-2 flex-wrap">
              <span>
                Items: <strong className="text-stone-900">{syncedSelectedItems.length}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Supplier POs:{' '}
                <strong className="text-stone-900">{supplierGroups.length}</strong>
              </span>
              {overallPoTotals.finalTotal > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono">
                    Est. PO:{' '}
                    <strong className="text-stone-900">
                      {currencySymbol}
                      {overallPoTotals.finalTotal.toLocaleString('en-IN', {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </strong>
                  </span>
                </>
              )}
            </div>
            {itemsMissingVendor.length > 0 && (
              <span className="text-[11px] font-semibold text-rose-600">
                {itemsMissingVendor.length} missing vendor
              </span>
            )}
          </div>

          {/* Primary & Secondary Action Buttons */}
          <div className="flex items-center justify-end gap-2">
            {step === 'BUILD' && (
              <>
                <button
                  id="po-review-supplier-orders-btn"
                  type="button"
                  disabled={syncedSelectedItems.length === 0 || isPlacingOrder}
                  onClick={handleProceedToPreview}
                  className="min-h-[44px] px-3 sm:px-4 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-800 text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-40 whitespace-nowrap shrink-0"
                >
                  <MessageSquare className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span className="hidden sm:inline">Preview &amp; WhatsApp</span>
                  <span className="sm:hidden">WhatsApp</span>
                </button>

                <button
                  id="po-place-order-btn"
                  type="button"
                  disabled={syncedSelectedItems.length === 0 || isPlacingOrder}
                  onClick={() => void handlePlacePurchaseOrders()}
                  className="flex-1 sm:flex-none min-h-[44px] px-4 sm:px-6 py-2 rounded-xl bg-[#FF5A1F] hover:bg-[#e24c16] text-white text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-2 shadow-xs transition-colors disabled:opacity-45 whitespace-nowrap"
                >
                  {isPlacingOrder ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin shrink-0" />
                      <span>Creating Order...</span>
                    </>
                  ) : (
                    <>
                      <ShoppingBag className="w-4 h-4 shrink-0" />
                      <span>{placeOrderButtonLabel}</span>
                    </>
                  )}
                </button>
              </>
            )}

            {step === 'PREVIEW' && (
              <>
                <button
                  id="po-preview-place-only-btn"
                  type="button"
                  disabled={isDispatchingAll || isPlacingOrder || supplierGroups.length === 0}
                  onClick={() => void handlePlacePurchaseOrders()}
                  className="min-h-[44px] px-3.5 sm:px-4 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-800 text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-1.5 transition-colors disabled:opacity-40 whitespace-nowrap shrink-0"
                >
                  <ShoppingBag className="w-4 h-4 shrink-0" />
                  <span>{isPlacingOrder ? 'Creating...' : 'Save PO Only'}</span>
                </button>
                <button
                  id="po-confirm-send-all-btn"
                  type="button"
                  disabled={isDispatchingAll || isPlacingOrder || supplierGroups.length === 0}
                  onClick={handleConfirmAndSendAllOrders}
                  className="flex-1 sm:flex-none min-h-[44px] px-4 sm:px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-40 whitespace-nowrap"
                >
                  <Send className="w-4 h-4 shrink-0" />
                  <span>Confirm &amp; Send WhatsApp</span>
                </button>
              </>
            )}

            {step === 'DISPATCH' && (
              <button
                id="po-dispatch-finish-btn"
                type="button"
                disabled={isDispatchingAll}
                onClick={onClose}
                className="flex-1 sm:flex-none min-h-[44px] px-6 py-2 rounded-xl bg-stone-900 hover:bg-stone-800 text-white text-xs sm:text-sm font-bold transition-colors disabled:opacity-40 whitespace-nowrap"
              >
                {isDispatchingAll ? 'Sending Orders...' : 'Close & View Purchase Orders'}
              </button>
            )}
          </div>
        </div>
      </footer>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(workspaceContent, document.body);
  }

  return workspaceContent;
};
