import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ShoppingCart,
  Plus,
  Trash2,
  AlertTriangle,
  TrendingUp,
  ShieldAlert,
  Calendar,
  FileText,
  Search,
  CheckCircle2,
  Download,
  Info,
  Eye,
  Printer,
  PackagePlus,
  Receipt,
  Check,
  ScanBarcode,
  History,
  PlusCircle,
  Sparkles,
  Camera,
  X,
} from 'lucide-react';
import { collection, onSnapshot, query, orderBy, limit } from 'firebase/firestore';
import { db, uploadInvoiceImage } from '../firebase/config';
import { useAuth } from '../context/AuthContext';
import {
  Item,
  Vendor,
  Department,
  Purchase,
  PurchaseItemRow,
  PurchaseStockTreatment,
  VendorPayment,
  PaymentMode,
  BarcodeFormat,
} from '../types';
import {
  getPurchasePaymentInfo,
} from '../services/calculations';
import {
  executePurchaseTransaction,
  executeVendorPaymentTransaction,
  PurchaseTransactionLineInput,
  reconcilePaymentWithPurchase,
} from '../services/restaurantService';
import { exportToPdf, exportToCsv, exportInwardPurchaseBillPdf } from '../services/exportService';
import { Modal } from '../components/common/Modal';
import { Badge } from '../components/common/Badge';
import { InwardItemSearchSelector } from '../components/purchases/InwardItemSearchSelector';
import {
  getAllActiveInventoryItems,
  getEffectiveCurrentItemRate,
  isActiveInventoryItem,
} from '../utils/inwardItemSearch';
import {
  COMMON_INWARD_UNITS,
  computeBillFinancialBreakdown,
  findMatchingInventoryItemByName,
  getBillItemStockTreatment,
  resolveBillSource,
} from '../utils/billRecords';
import { getLocalDateKey, isValidCalendarDateKey } from '../utils/issueManagement';
import { validatePurchaseCalculationsApi } from '../services/procurementService';
import {
  computePurchaseDocumentTotals,
  computePurchaseLineTaxDiscount,
  resolveLegacySafeLineTaxDiscount,
  type DiscountType,
  type GstSupplyType,
  type RoundOffMode,
} from '../utils/purchaseTaxDiscount';
import {
  ItemTaxDiscountControls,
  PurchaseTotalsSummaryCard,
  SupplyTypeSelector,
  type ItemTaxDiscountControlValues,
} from '../components/purchaseOrders/ItemTaxDiscountEditor';
import {
  computeConvertedStockQuantity,
  findItemByScannedBarcode,
  formatPackConversionSummary,
} from '../utils/barcodeUtils';
import { canRegisterItemBarcode } from '../utils/rbac';
import { primeCameraStreamFromUserGesture } from '../utils/cameraScannerUtils';
import { unlockScannerAudio } from '../utils/scannerSound';
import {
  MobileBarcodeScannerModal,
  ScannedBarcodeEvent,
  ScannerFeedbackBanner,
} from '../components/barcode/MobileBarcodeScannerModal';
import {
  InwardBarcodeNewItemPayload,
  RegisterBarcodeItemModal,
} from '../components/barcode/RegisterBarcodeItemModal';
import { ScanHistoryModal } from '../components/barcode/ScanHistoryModal';
import {
  AiInvoiceApplyPayload,
  AiInvoiceScannerModal,
} from '../components/purchases/AiInvoiceScannerModal';
import { findDuplicatePurchaseBill } from '../utils/invoiceScannerUtils';

interface InwardDraftRow {
  rowId: string;
  itemId: string;
  quantity: number;
  rate: number;
  isRateManuallyEdited?: boolean;
  stockTreatment: PurchaseStockTreatment;
  isCustomItem?: boolean;
  customName?: string;
  customUnit?: string;
  customCategory?: string;
  customBarcode?: string;
  customBarcodeFormat?: BarcodeFormat;
  customInternalItemCode?: string;
  customDepartmentId?: string;
  customDepartmentName?: string;
  customMinStock?: number;
  scannedBarcode?: string;
  barcodeFormat?: BarcodeFormat;
  scannedPackCount?: number;
  packageUnitLabel?: string;
  packageConversionFactor?: number;
  discountEnabled: boolean;
  discountType: DiscountType;
  discountValue: number;
  gstEnabled: boolean;
  gstPercent: number;
  hsnSac: string;
}

export const PurchasesView: React.FC = () => {
  const {
    activeRestaurant,
    activeRestaurantId,
    user,
    userProfile,
    activeRole,
    activePermissions,
    hasPermission,
  } = useAuth();

  const canCreateInward = hasPermission('create_inward');
  const canViewVendorPayments = hasPermission('view_vendor_payments');
  const canManageVendorPayments = hasPermission('manage_vendor_payments');
  const canRegisterBarcode = canRegisterItemBarcode(activeRole, activePermissions);

  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [itemsLoading, setItemsLoading] = useState(true);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [payments, setPayments] = useState<VendorPayment[]>([]);
  const [loading, setLoading] = useState(true);

  // Barcode scanner & history modal state
  const [isInwardScannerOpen, setIsInwardScannerOpen] = useState(false);
  const [inwardScannerFeedback, setInwardScannerFeedback] = useState<ScannerFeedbackBanner | null>(null);
  const [inwardAutoAddPack, setInwardAutoAddPack] = useState(true);
  const [registerUnknownBarcode, setRegisterUnknownBarcode] = useState<{
    isOpen: boolean;
    code: string;
    format: BarcodeFormat;
  } | null>(null);
  const [isScanHistoryOpen, setIsScanHistoryOpen] = useState(false);

  // New Purchase Form Modal
  const rowIdCounterRef = useRef(0);
  const createRowId = useCallback(() => {
    rowIdCounterRef.current += 1;
    return `inward_row_${rowIdCounterRef.current}`;
  }, []);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [billNumber, setBillNumber] = useState('');
  const [billDate, setBillDate] = useState(() => getLocalDateKey(new Date()));
  const [selectedVendorId, setSelectedVendorId] = useState('');
  const [supplyType, setSupplyType] = useState<GstSupplyType>('INTRA_STATE');
  const [roundOffMode, setRoundOffMode] = useState<RoundOffMode>('AUTO');
  const [manualRoundOff, setManualRoundOff] = useState<number>(0);
  const [rows, setRows] = useState<InwardDraftRow[]>([]);
  const [isAiInvoiceScannerOpen, setIsAiInvoiceScannerOpen] = useState(false);
  const [invoiceAttachmentFile, setInvoiceAttachmentFile] = useState<File | null>(null);
  const [invoiceAttachmentPreview, setInvoiceAttachmentPreview] = useState<string | null>(null);
  const [overallDiscountAmount, setOverallDiscountAmount] = useState<number>(0);
  const [aiScanUsed, setAiScanUsed] = useState(false);
  const [aiScanConfidence, setAiScanConfidence] = useState<'HIGH' | 'MEDIUM' | 'LOW' | undefined>(
    undefined
  );
  const manualAttachmentInputRef = useRef<HTMLInputElement | null>(null);

  // Explicit confirmation prompt before creating new inventory item(s) from custom rows
  const [pendingNewInventoryConfirm, setPendingNewInventoryConfirm] = useState<{
    isOpen: boolean;
    customRows: Array<{
      rowId: string;
      name: string;
      unit: string;
      category: string;
      quantity: number;
      rate: number;
      total: number;
    }>;
  }>({ isOpen: false, customRows: [] });

  // Override purchase safeguard
  const [isOverride, setIsOverride] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Inward Purchase Details Modal state
  const [viewingPurchase, setViewingPurchase] = useState<Purchase | null>(null);
  const [showPurchaseAttachmentPreview, setShowPurchaseAttachmentPreview] = useState(false);

  // Bill Payment Modal state
  const [payingPurchase, setPayingPurchase] = useState<Purchase | null>(null);
  const [payAmount, setPayAmount] = useState<number>(0);
  const [payMode, setPayMode] = useState<PaymentMode>('BANK_TRANSFER');
  const [payDate, setPayDate] = useState<string>(new Date().toISOString().slice(0, 10));
  const [payReference, setPayReference] = useState<string>('');
  const [payNotes, setPayNotes] = useState<string>('');
  const [submittingPayment, setSubmittingPayment] = useState<boolean>(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);

  // Filter state
  const [searchQuery, setSearchQuery] = useState('');
  const [filterVendorId, setFilterVendorId] = useState('ALL');

  const currencySymbol = activeRestaurant?.currencySymbol || '₹';

  useEffect(() => {
    setPurchases([]);
    setItems([]);
    setVendors([]);
    setPayments([]);

    if (!activeRestaurantId) {
      setLoading(false);
      setItemsLoading(false);
      return;
    }

    setLoading(true);
    setItemsLoading(true);

    const unsubPurchases = onSnapshot(
      query(collection(db, 'restaurants', activeRestaurantId, 'purchases'), orderBy('createdAt', 'desc'), limit(150)),
      (snap) => {
        setPurchases(
          snap.docs.map((d) => {
            const data = d.data() as Purchase;
            return { ...data, id: d.id };
          })
        );
        setLoading(false);
      },
      (err) => {
        console.error('Failed to load inward purchases:', err);
        setLoading(false);
      }
    );

    // Load the restaurant's complete inventory (no limit or category restriction) for full active item search
    const unsubItems = onSnapshot(
      collection(db, 'restaurants', activeRestaurantId, 'items'),
      (snap) => {
        setItems(
          snap.docs.map((d) => {
            const data = d.data() as Item;
            return { ...data, id: data.id || d.id };
          })
        );
        setItemsLoading(false);
      },
      (err) => {
        console.error('Failed to load inventory items:', err);
        setItemsLoading(false);
      }
    );

    const unsubVendors = onSnapshot(
      collection(db, 'restaurants', activeRestaurantId, 'vendors'),
      (snap) => {
        const list = snap.docs.map((d) => d.data() as Vendor);
        setVendors(list);
      },
      (err) => console.error('Failed to load vendors:', err)
    );

    const unsubDepts = onSnapshot(
      collection(db, 'restaurants', activeRestaurantId, 'departments'),
      (snap) => {
        setDepartments(
          snap.docs.map((d) => ({ ...(d.data() as Department), id: d.id }))
        );
      },
      (err) => console.error('Failed to load departments:', err)
    );

    let unsubPayments = () => {};
    if (canViewVendorPayments) {
      unsubPayments = onSnapshot(
        query(collection(db, 'restaurants', activeRestaurantId, 'vendorPayments'), orderBy('createdAt', 'desc'), limit(100)),
        (snap) => {
          setPayments(snap.docs.map((d) => d.data() as VendorPayment));
        },
        (err) => console.error('Failed to load vendor payments:', err)
      );
    }

    return () => {
      unsubPurchases();
      unsubItems();
      unsubVendors();
      unsubDepts();
      unsubPayments();
    };
  }, [activeRestaurantId, canViewVendorPayments]);

  // Pre-compute complete active inventory list & lookup map once for high-performance searching across large catalogs
  const activeItems = useMemo(() => getAllActiveInventoryItems(items), [items]);
  const itemsById = useMemo(() => {
    const map = new Map<string, Item>();
    for (const item of items) {
      if (item?.id) map.set(item.id, item);
    }
    return map;
  }, [items]);
  const itemsByIdRef = useRef(itemsById);
  itemsByIdRef.current = itemsById;

  // Set of all item IDs currently selected in the bill (used to prevent accidental duplicate rows)
  const selectedRowItemIds = useMemo(
    () => new Set(rows.map((r) => r.itemId).filter(Boolean)),
    [rows]
  );

  // Keep unedited selected rows automatically synced if an item's Current Item Rate updates live in Firestore
  useEffect(() => {
    if (!isModalOpen) return;
    setRows((prev) => {
      let changed = false;
      const next = prev.map((row) => {
        if (!row.itemId || row.isRateManuallyEdited) return row;
        const latestItem = itemsById.get(row.itemId);
        if (!latestItem) return row;
        const latestCurrentRate = getEffectiveCurrentItemRate(latestItem);
        if (row.rate !== latestCurrentRate) {
          changed = true;
          return { ...row, rate: latestCurrentRate };
        }
        return row;
      });
      return changed ? next : prev;
    });
  }, [isModalOpen, itemsById]);

  const handleClosePurchaseModal = useCallback(() => {
    setPendingNewInventoryConfirm({ isOpen: false, customRows: [] });
    setIsInwardScannerOpen(false);
    setRegisterUnknownBarcode(null);
    setIsAiInvoiceScannerOpen(false);
    setIsModalOpen(false);
  }, []);

  const resetInwardFormState = useCallback(() => {
    setBillNumber('');
    setBillDate(getLocalDateKey(new Date(), activeRestaurant?.timezone));
    setSelectedVendorId(vendors[0]?.id || '');
    setSupplyType('INTRA_STATE');
    setRoundOffMode('AUTO');
    setManualRoundOff(0);
    setInvoiceAttachmentFile(null);
    setInvoiceAttachmentPreview(null);
    setOverallDiscountAmount(0);
    setAiScanUsed(false);
    setAiScanConfidence(undefined);
    setRows([
      {
        rowId: createRowId(),
        itemId: '',
        quantity: 1,
        rate: 0,
        isRateManuallyEdited: false,
        stockTreatment: 'ADD_TO_INVENTORY',
        isCustomItem: false,
        discountEnabled: false,
        discountType: 'PERCENT',
        discountValue: 0,
        gstEnabled: false,
        gstPercent: 0,
        hsnSac: '',
      },
    ]);
    setPendingNewInventoryConfirm({ isOpen: false, customRows: [] });
    setIsOverride(false);
    setOverrideReason('');
    setFormError(null);
  }, [activeRestaurant?.timezone, vendors, createRowId]);

  const openNewPurchaseModal = () => {
    resetInwardFormState();
    setIsModalOpen(true);
  };

  const openAiScanPurchaseModal = () => {
    resetInwardFormState();
    setIsModalOpen(true);
    setIsAiInvoiceScannerOpen(true);
  };

  const handleApplyAiScannedBill = useCallback(
    (payload: AiInvoiceApplyPayload) => {
      if (payload.vendorId) setSelectedVendorId(payload.vendorId);
      setBillNumber(payload.invoiceNumber);
      setBillDate(payload.invoiceDate);
      setSupplyType(payload.supplyType);
      setRoundOffMode(payload.roundOffMode);
      setManualRoundOff(payload.manualRoundOff);
      setOverallDiscountAmount(payload.overallDiscountAmount);
      setAiScanUsed(true);
      setAiScanConfidence(payload.aiConfidence);

      if (payload.attachedFile) {
        setInvoiceAttachmentFile(payload.attachedFile);
        setInvoiceAttachmentPreview(payload.attachedPreviewUrl);
      }

      const mappedRows: InwardDraftRow[] = payload.items.map((it) => {
        if (!it.isCustomItem && it.inventoryItemId) {
          return {
            rowId: createRowId(),
            itemId: it.inventoryItemId,
            quantity: it.quantity,
            rate: it.rate,
            isRateManuallyEdited: true,
            stockTreatment: it.stockTreatment,
            isCustomItem: false,
            discountEnabled: it.discountEnabled,
            discountType: it.discountType,
            discountValue: it.discountValue,
            gstEnabled: it.gstEnabled,
            gstPercent: it.gstPercent,
            hsnSac: it.hsnSac,
          };
        }
        return {
          rowId: createRowId(),
          itemId: '',
          quantity: it.quantity,
          rate: it.rate,
          isRateManuallyEdited: true,
          stockTreatment: it.stockTreatment,
          isCustomItem: true,
          customName: it.itemName,
          customUnit: it.unit || 'Pcs',
          customCategory: 'General',
          discountEnabled: it.discountEnabled,
          discountType: it.discountType,
          discountValue: it.discountValue,
          gstEnabled: it.gstEnabled,
          gstPercent: it.gstPercent,
          hsnSac: it.hsnSac,
        };
      });

      if (mappedRows.length > 0) {
        setRows(mappedRows);
      }
      setFormError(null);
      setIsAiInvoiceScannerOpen(false);
    },
    [createRowId]
  );

  const duplicateBillMatch = useMemo(() => {
    const vendorObj = vendors.find((v) => v.id === selectedVendorId);
    return findDuplicatePurchaseBill({
      billNumber,
      vendorId: selectedVendorId,
      vendorName: vendorObj?.name || '',
      purchases,
    });
  }, [billNumber, selectedVendorId, vendors, purchases]);

  const addRow = useCallback(() => {
    setRows((prev) => [
      ...prev,
      {
        rowId: createRowId(),
        itemId: '',
        quantity: 1,
        rate: 0,
        isRateManuallyEdited: false,
        stockTreatment: 'ADD_TO_INVENTORY',
        isCustomItem: false,
        discountEnabled: false,
        discountType: 'PERCENT',
        discountValue: 0,
        gstEnabled: false,
        gstPercent: 0,
        hsnSac: '',
      },
    ]);
  }, [createRowId]);

  const addCustomRow = useCallback(() => {
    setRows((prev) => [
      ...prev,
      {
        rowId: createRowId(),
        itemId: '',
        quantity: 1,
        rate: 0,
        isRateManuallyEdited: true,
        stockTreatment: 'BILL_RECORD_ONLY',
        isCustomItem: true,
        customName: '',
        customUnit: 'Pcs',
        customCategory: 'General',
        discountEnabled: false,
        discountType: 'PERCENT',
        discountValue: 0,
        gstEnabled: false,
        gstPercent: 0,
        hsnSac: '',
      },
    ]);
    setFormError(null);
  }, [createRowId]);

  const removeRowById = useCallback((rowId: string) => {
    setRows((prev) => {
      if (prev.length <= 1) {
        return prev.map((r) =>
          r.rowId === rowId
            ? {
                ...r,
                itemId: '',
                quantity: 1,
                rate: 0,
                isRateManuallyEdited: false,
                stockTreatment: 'ADD_TO_INVENTORY',
                isCustomItem: false,
                customName: '',
                customUnit: 'Pcs',
                customCategory: 'General',
                discountEnabled: false,
                discountType: 'PERCENT',
                discountValue: 0,
                gstEnabled: false,
                gstPercent: 0,
                hsnSac: '',
              }
            : r
        );
      }
      return prev.filter((r) => r.rowId !== rowId);
    });
  }, []);

  const handleSelectRowItem = useCallback((rowId: string, selected: Item | null) => {
    setRows((prev) =>
      prev.map((row) => {
        if (row.rowId !== rowId) return row;
        if (!selected) {
          return { ...row, itemId: '', rate: 0, isRateManuallyEdited: false };
        }
        // Always resolve the latest saved inventory record from live Firestore state
        const latestItem = itemsByIdRef.current.get(selected.id) || selected;
        const defaultRate = getEffectiveCurrentItemRate(latestItem);
        return {
          ...row,
          isCustomItem: false,
          customName: undefined,
          customUnit: undefined,
          itemId: latestItem.id,
          rate: defaultRate,
          isRateManuallyEdited: false,
        };
      })
    );
    setFormError(null);
  }, []);

  const handleSwitchCustomRowToExisting = useCallback((rowId: string, existingItem: Item) => {
    const latestItem = itemsByIdRef.current.get(existingItem.id) || existingItem;
    const defaultRate = getEffectiveCurrentItemRate(latestItem);
    setRows((prev) =>
      prev.map((row) =>
        row.rowId === rowId
          ? {
              ...row,
              isCustomItem: false,
              customName: undefined,
              customUnit: undefined,
              customCategory: undefined,
              itemId: latestItem.id,
              rate: row.rate > 0 ? row.rate : defaultRate,
              isRateManuallyEdited: row.rate > 0,
              stockTreatment: 'ADD_TO_INVENTORY',
            }
          : row
      )
    );
    setFormError(null);
  }, []);

  const updateRowStockTreatment = useCallback((rowId: string, treatment: PurchaseStockTreatment) => {
    setRows((prev) =>
      prev.map((row) => (row.rowId === rowId ? { ...row, stockTreatment: treatment } : row))
    );
    setFormError(null);
  }, []);

  const updateCustomRowField = useCallback(
    (rowId: string, field: 'customName' | 'customUnit' | 'customCategory', value: string) => {
      setRows((prev) =>
        prev.map((row) => (row.rowId === rowId ? { ...row, [field]: value } : row))
      );
      setFormError(null);
    },
    []
  );

  const updateRowNumericField = useCallback(
    (rowId: string, field: 'quantity' | 'rate', value: number) => {
      setRows((prev) =>
        prev.map((row) =>
          row.rowId === rowId
            ? {
                ...row,
                [field]: value,
                ...(field === 'rate' ? { isRateManuallyEdited: true } : {}),
              }
            : row
        )
      );
      setFormError(null);
    },
    []
  );

  const updateRowTaxDiscount = useCallback(
    (rowId: string, patch: Partial<ItemTaxDiscountControlValues>) => {
      setRows((prev) =>
        prev.map((row) => (row.rowId === rowId ? { ...row, ...patch } : row))
      );
      setFormError(null);
    },
    []
  );

  const computedRowTaxDiscounts = useMemo(
    () =>
      rows.map((r) =>
        computePurchaseLineTaxDiscount({
          quantity: Number(r.quantity) || 0,
          rate: Number(r.rate) || 0,
          supplyType,
          discountEnabled: r.discountEnabled,
          discountType: r.discountType,
          discountValue: r.discountValue,
          gstEnabled: r.gstEnabled,
          gstPercent: r.gstPercent,
          hsnSac: r.hsnSac,
        })
      ),
    [rows, supplyType]
  );

  // Process rows with Unified GST & Discount + AI Price Guard & Purchase Protection calculations
  const analyzedRows: PurchaseTransactionLineInput[] = useMemo(
    () =>
      rows.map((r, idx) => {
        const currentRate = Number(r.rate) || 0;
        const qty = Number(r.quantity) || 0;
        const computed = computedRowTaxDiscounts[idx];
        const lineTotal = computed.finalAmount;
        const stockTreatment: PurchaseStockTreatment =
          r.stockTreatment === 'BILL_RECORD_ONLY' ? 'BILL_RECORD_ONLY' : 'ADD_TO_INVENTORY';

        const taxDiscFields = {
          hsnSac: computed.hsnSac,
          discountEnabled: r.discountEnabled,
          discountType: r.discountType,
          discountValue: r.discountValue,
          gstEnabled: r.gstEnabled,
          gstPercent: r.gstPercent,
        };

        if (r.isCustomItem) {
          return {
            itemId: '',
            itemName: (r.customName || '').trim(),
            category: (r.customCategory || 'General').trim() || 'General',
            unit: (r.customUnit || 'Pcs').trim() || 'Pcs',
            quantity: qty,
            rate: currentRate,
            purchaseRate: currentRate,
            total: lineTotal,
            amount: lineTotal,
            stockTreatment,
            isCustomItem: true,
            createNewInventoryItem: stockTreatment === 'ADD_TO_INVENTORY',
            newItemMeta: {
              category: (r.customCategory || 'General').trim() || 'General',
              targetStockDays: activeRestaurant?.defaultTargetDays || 5,
              ...(r.customDepartmentId ? { departmentId: r.customDepartmentId } : {}),
              ...(r.customDepartmentName ? { departmentName: r.customDepartmentName } : {}),
              ...(r.customMinStock !== undefined ? { minimumStock: r.customMinStock } : {}),
              ...(r.customBarcode ? { barcode: r.customBarcode } : {}),
              ...(r.customBarcodeFormat ? { barcodeFormat: r.customBarcodeFormat } : {}),
              ...(r.customInternalItemCode ? { internalItemCode: r.customInternalItemCode } : {}),
              ...(r.packageUnitLabel ? { packageUnitLabel: r.packageUnitLabel } : {}),
              ...(r.packageConversionFactor
                ? { packageConversionFactor: r.packageConversionFactor }
                : {}),
            },
            ...(r.scannedBarcode ? { scannedBarcode: r.scannedBarcode } : {}),
            ...(r.barcodeFormat ? { barcodeFormat: r.barcodeFormat } : {}),
            ...(r.scannedPackCount ? { scannedPackCount: r.scannedPackCount } : {}),
            ...(r.packageUnitLabel ? { packageUnitLabel: r.packageUnitLabel } : {}),
            ...(r.packageConversionFactor
              ? { packageConversionFactor: r.packageConversionFactor }
              : {}),
            previousRate: 0,
            priceHikeAbsolute: 0,
            priceHikePercent: 0,
            isPriceHike: false,
            currentStock: 0,
            targetStockDays: activeRestaurant?.defaultTargetDays || 5,
            isAboveTarget: false,
            ...taxDiscFields,
          };
        }

        const item = r.itemId ? itemsById.get(r.itemId) : undefined;
        const isAddingToStock = stockTreatment === 'ADD_TO_INVENTORY';
        const prevRate = isAddingToStock ? item?.lastPurchaseRate || 0 : 0;
        const hikeAbs = isAddingToStock ? currentRate - prevRate : 0;
        const hikePct =
          isAddingToStock && prevRate > 0 ? Number(((hikeAbs / prevRate) * 100).toFixed(2)) : 0;
        const isPriceHike = Boolean(item) && isAddingToStock && hikeAbs > 0 && prevRate > 0;

        const currentStock = item?.currentStock || 0;
        const targetDays = item?.targetStockDays || 5;
        const isAboveTarget = Boolean(
          isAddingToStock && item?.maximumStock && currentStock >= item.maximumStock
        );

        return {
          itemId: r.itemId,
          itemName: item?.name || '',
          category: item?.category || 'General',
          unit: item?.unit || 'Unit',
          quantity: qty,
          rate: currentRate,
          purchaseRate: currentRate,
          total: lineTotal,
          amount: lineTotal,
          stockTreatment,
          isCustomItem: false,
          ...(r.scannedBarcode ? { scannedBarcode: r.scannedBarcode } : {}),
          ...(r.barcodeFormat ? { barcodeFormat: r.barcodeFormat } : {}),
          ...(r.scannedPackCount ? { scannedPackCount: r.scannedPackCount } : {}),
          ...(r.packageUnitLabel ? { packageUnitLabel: r.packageUnitLabel } : {}),
          ...(r.packageConversionFactor
            ? { packageConversionFactor: r.packageConversionFactor }
            : {}),
          previousRate: prevRate,
          priceHikeAbsolute: Number(hikeAbs.toFixed(2)),
          priceHikePercent: hikePct,
          isPriceHike,
          currentStock,
          targetStockDays: targetDays,
          isAboveTarget,
          ...taxDiscFields,
        };
      }),
    [rows, computedRowTaxDiscounts, itemsById, activeRestaurant?.defaultTargetDays]
  );

  const inwardTotals = useMemo(
    () =>
      computePurchaseDocumentTotals(computedRowTaxDiscounts, {
        supplyType,
        roundOffMode,
        manualRoundOff,
      }),
    [computedRowTaxDiscounts, supplyType, roundOffMode, manualRoundOff]
  );

  const stockItemsSubtotal = Number(
    analyzedRows
      .filter((r) => r.stockTreatment !== 'BILL_RECORD_ONLY')
      .reduce((sum, r) => sum + r.total, 0)
      .toFixed(2)
  );
  const nonStockItemsSubtotal = Number(
    analyzedRows
      .filter((r) => r.stockTreatment === 'BILL_RECORD_ONLY')
      .reduce((sum, r) => sum + r.total, 0)
      .toFixed(2)
  );
  const totalAmount = inwardTotals.taxableValue;
  const grandTotal = inwardTotals.finalTotal;

  // Determine if any ADD_TO_INVENTORY item triggers the Purchase Protection safeguard
  const hasAboveTargetItems = analyzedRows.some(
    (r) => r.stockTreatment !== 'BILL_RECORD_ONLY' && r.isAboveTarget
  );

  const validateAndPrepareSubmission = (): {
    valid: boolean;
    customInventoryCandidates: Array<{
      rowId: string;
      name: string;
      unit: string;
      category: string;
      quantity: number;
      rate: number;
      total: number;
    }>;
  } => {
    if (!billNumber.trim()) {
      setFormError('Please enter the vendor Bill / Invoice Number.');
      return { valid: false, customInventoryCandidates: [] };
    }
    if (!billDate || !isValidCalendarDateKey(billDate)) {
      setFormError('Please select a valid Invoice / Bill Date.');
      return { valid: false, customInventoryCandidates: [] };
    }
    if (!selectedVendorId) {
      setFormError('Please select a vendor.');
      return { valid: false, customInventoryCandidates: [] };
    }
    if (duplicateBillMatch.isDuplicate) {
      setFormError(duplicateBillMatch.reason);
      return { valid: false, customInventoryCandidates: [] };
    }
    if (analyzedRows.length === 0) {
      setFormError('Please add at least one item.');
      return { valid: false, customInventoryCandidates: [] };
    }

    const seenInventoryTreatments = new Set<string>();
    const seenCustomNewNames = new Set<string>();
    const customInventoryCandidates: Array<{
      rowId: string;
      name: string;
      unit: string;
      category: string;
      quantity: number;
      rate: number;
      total: number;
    }> = [];

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row.isCustomItem) {
        const cleanName = (row.customName || '').trim();
        const cleanUnit = (row.customUnit || '').trim();
        if (!cleanName) {
          setFormError(`Please enter a Custom Item Name for row #${i + 1}.`);
          return { valid: false, customInventoryCandidates: [] };
        }
        if (!cleanUnit) {
          setFormError(`Please select or enter a Unit of Measure (UOM) for "${cleanName}".`);
          return { valid: false, customInventoryCandidates: [] };
        }
        if (!Number.isFinite(row.quantity) || row.quantity <= 0) {
          setFormError(`Quantity for "${cleanName}" must be greater than 0.`);
          return { valid: false, customInventoryCandidates: [] };
        }
        if (!Number.isFinite(row.rate) || row.rate < 0) {
          setFormError(`Purchase rate for "${cleanName}" cannot be negative.`);
          return { valid: false, customInventoryCandidates: [] };
        }

        if (row.stockTreatment === 'ADD_TO_INVENTORY') {
          const existingMatch = findMatchingInventoryItemByName(cleanName, items);
          if (existingMatch) {
            setFormError(
              `"${cleanName}" already exists in Current Stock Inventory as "${existingMatch.name} (${existingMatch.unit})". Use "Switch to existing item" in row #${i + 1} instead of creating a duplicate.`
            );
            return { valid: false, customInventoryCandidates: [] };
          }
          const normalized = cleanName.toLowerCase().replace(/\s+/g, ' ');
          if (seenCustomNewNames.has(normalized)) {
            setFormError(
              `Custom item "${cleanName}" appears multiple times for inventory creation. Please combine them into one row.`
            );
            return { valid: false, customInventoryCandidates: [] };
          }
          seenCustomNewNames.add(normalized);
          customInventoryCandidates.push({
            rowId: row.rowId,
            name: cleanName,
            unit: cleanUnit,
            category: (row.customCategory || 'General').trim() || 'General',
            quantity: Number(row.quantity),
            rate: Number(row.rate),
            total: Number((Number(row.quantity) * Number(row.rate)).toFixed(2)),
          });
        }
        continue;
      }

      if (!row.itemId) {
        setFormError(`Please search and select an inventory item for row #${i + 1}, or remove empty rows.`);
        return { valid: false, customInventoryCandidates: [] };
      }
      const selectedItem = itemsById.get(row.itemId);
      if (!selectedItem || !isActiveInventoryItem(selectedItem)) {
        setFormError(
          `Row #${i + 1} references an inactive or unavailable item. Please choose an active inventory item.`
        );
        return { valid: false, customInventoryCandidates: [] };
      }
      const dupKey = `${row.itemId}::${row.stockTreatment}`;
      if (seenInventoryTreatments.has(dupKey)) {
        setFormError(
          `"${selectedItem.name}" is listed more than once with the same stock treatment. Please combine quantities into a single row.`
        );
        return { valid: false, customInventoryCandidates: [] };
      }
      seenInventoryTreatments.add(dupKey);

      if (!Number.isFinite(row.quantity) || row.quantity <= 0) {
        setFormError(`Received quantity for "${selectedItem.name}" must be greater than 0.`);
        return { valid: false, customInventoryCandidates: [] };
      }
      if (!Number.isFinite(row.rate) || row.rate < 0) {
        setFormError(`Actual purchase rate for "${selectedItem.name}" cannot be negative.`);
        return { valid: false, customInventoryCandidates: [] };
      }
    }

    if (hasAboveTargetItems && (!isOverride || !overrideReason.trim())) {
      setFormError(
        'Purchase Protection: One or more inventory items already have stock above target. Check "Override Purchase Safeguard Warning" and enter a reason.'
      );
      return { valid: false, customInventoryCandidates: [] };
    }

    return { valid: true, customInventoryCandidates };
  };

  const commitPurchaseTransaction = async () => {
    if (!activeRestaurantId || submitting) return;
    const vendorObj = vendors.find((v) => v.id === selectedVendorId);
    try {
      setSubmitting(true);
      setFormError(null);

      // Authoritative backend calculation validation before Firestore commit
      await validatePurchaseCalculationsApi({
        restaurantId: activeRestaurantId,
        supplyType,
        roundOffMode,
        manualRoundOff,
        items: analyzedRows.map((row) => ({
          itemId: row.itemId,
          itemName: row.itemName,
          quantity: row.quantity,
          rate: row.rate,
          discountEnabled: row.discountEnabled,
          discountType: row.discountType,
          discountValue: row.discountValue,
          gstEnabled: row.gstEnabled,
          gstPercent: row.gstPercent,
          hsnSac: row.hsnSac,
        })),
      });

      let uploadedImageUrl = '';
      let uploadedImagePath = '';
      let uploadedFileName = invoiceAttachmentFile?.name || '';
      let uploadedMimeType = invoiceAttachmentFile?.type || '';

      if (invoiceAttachmentFile) {
        const uploaded = await uploadInvoiceImage(
          activeRestaurantId,
          `inward_${Date.now()}`,
          invoiceAttachmentFile
        );
        uploadedImageUrl = uploaded.downloadUrl;
        uploadedImagePath = uploaded.storagePath;
        uploadedFileName = uploaded.fileName;
        uploadedMimeType = uploaded.mimeType;
      }

      await executePurchaseTransaction(
        activeRestaurantId,
        {
          billNumber: billNumber.trim(),
          billDate,
          vendorId: selectedVendorId,
          vendorName: vendorObj?.name || 'Vendor',
          totalAmount: grandTotal,
          netAmount: grandTotal,
          paymentStatus: 'unpaid',
          supplyType,
          roundOffMode,
          manualRoundOff,
          isOverride,
          overrideReason: isOverride ? overrideReason.trim() : undefined,
          invoiceImageUrl: uploadedImageUrl || undefined,
          invoiceImagePath: uploadedImagePath || undefined,
          invoiceFileName: uploadedFileName || undefined,
          invoiceMimeType: uploadedMimeType || undefined,
          overallDiscountAmount: overallDiscountAmount > 0 ? overallDiscountAmount : undefined,
          aiScanUsed: aiScanUsed || undefined,
          aiScanConfidence,
          items: analyzedRows,
          recordedByUid: user?.uid || 'staff',
          recordedByName: userProfile?.name || user?.displayName || 'Staff',
        },
        activeRestaurant?.priceHikeThresholdPercent || 2.0
      );

      setPendingNewInventoryConfirm({ isOpen: false, customRows: [] });
      setIsModalOpen(false);
    } catch (err: any) {
      console.error('Purchase submission failed:', err);
      setPendingNewInventoryConfirm({ isOpen: false, customRows: [] });
      setFormError(err?.message || 'Transaction failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitPurchase = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!activeRestaurantId) return;

    const check = validateAndPrepareSubmission();
    if (!check.valid) return;

    // Never silently create new inventory items — always require explicit user confirmation
    if (check.customInventoryCandidates.length > 0) {
      setPendingNewInventoryConfirm({
        isOpen: true,
        customRows: check.customInventoryCandidates,
      });
      return;
    }

    await commitPurchaseTransaction();
  };

  const filteredPurchases = purchases.filter((p) => {
    const q = searchQuery.toLowerCase();
    const matchSearch =
      p.billNumber.toLowerCase().includes(q) ||
      p.vendorName.toLowerCase().includes(q) ||
      (p.items || []).some((it) => (it.itemName || '').toLowerCase().includes(q));
    const matchVendor = filterVendorId === 'ALL' || p.vendorId === filterVendorId;
    return matchSearch && matchVendor;
  });

  const openPayModal = (p: Purchase) => {
    const payInfo = getPurchasePaymentInfo(p);
    setPayingPurchase(p);
    setPayAmount(payInfo.remainingAmount);
    setPayMode('BANK_TRANSFER');
    setPayDate(new Date().toISOString().slice(0, 10));
    setPayReference('');
    setPayNotes(`Payment for Bill #${p.billNumber}`);
    setPaymentError(null);
  };

  const handleConfirmPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRestaurantId || !payingPurchase) return;

    const payInfo = getPurchasePaymentInfo(payingPurchase);
    const amount = Number(payAmount);

    if (amount <= 0) {
      setPaymentError('Payment amount must be greater than zero.');
      return;
    }

    if (amount > payInfo.remainingAmount + 0.01) {
      setPaymentError(
        `Payment amount (${currencySymbol}${amount.toFixed(2)}) exceeds invoice remaining due of ${currencySymbol}${payInfo.remainingAmount.toFixed(2)}.`
      );
      return;
    }

    try {
      setSubmittingPayment(true);
      setPaymentError(null);

      await executeVendorPaymentTransaction(activeRestaurantId, {
        vendorId: payingPurchase.vendorId,
        vendorName: payingPurchase.vendorName,
        purchaseId: payingPurchase.id,
        billNumber: payingPurchase.billNumber,
        amount,
        paymentMode: payMode,
        paymentDate: payDate || new Date().toISOString().slice(0, 10),
        reference: payReference.trim(),
        notes: payNotes.trim(),
        recordedByUid: user?.uid || 'staff',
        recordedByName: userProfile?.name || user?.displayName || 'Staff',
      });

      setPayingPurchase(null);
    } catch (err: any) {
      console.error('Invoice payment failed:', err);
      setPaymentError(err?.message || 'Payment transaction failed');
    } finally {
      setSubmittingPayment(false);
    }
  };

  const handleReconcileUnlinkedPayment = async (paymentId: string, purchaseId: string) => {
    if (!activeRestaurantId) return;
    try {
      setSubmittingPayment(true);
      setPaymentError(null);
      await reconcilePaymentWithPurchase(activeRestaurantId, {
        paymentId,
        purchaseId,
        recordedByUid: user?.uid || 'staff',
        recordedByName: userProfile?.name || user?.displayName || 'Staff',
      });
      setPayingPurchase(null);
    } catch (err: any) {
      console.error('Reconciliation failed:', err);
      setPaymentError(err?.message || 'Failed to reconcile payment voucher with bill.');
    } finally {
      setSubmittingPayment(false);
    }
  };

  const handleExportCsv = () => {
    const headers = [
      'Bill Number',
      'PO Number',
      'Bill Date',
      'Vendor',
      'Items Count',
      'Total Amount',
      'Paid Amount',
      'Remaining Balance',
      'Payment Status',
      'Safeguard Override',
    ];
    const rows = filteredPurchases.map((p) => {
      const payInfo = getPurchasePaymentInfo(p);
      return [
        p.billNumber,
        p.poNumber || 'Direct Purchase',
        p.billDate,
        p.vendorName,
        p.itemsCount,
        p.netAmount,
        payInfo.paidAmount,
        payInfo.remainingAmount,
        payInfo.displayStatus,
        p.isOverride ? `Yes (${p.overrideReason})` : 'No',
      ];
    });
    exportToCsv(`purchases_${activeRestaurant?.name || 'store'}`, headers, rows);
  };

  const handleExportPdf = () => {
    const fmt = (n: number) =>
      `${currencySymbol}${(Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const headers = ['Bill #', 'PO #', 'Date', 'Vendor', 'Items', 'Total Amount', 'Paid', 'Due', 'Status'];
    let totalInward = 0;
    let totalPaid = 0;
    let totalDue = 0;

    const rows = filteredPurchases.map((p) => {
      const payInfo = getPurchasePaymentInfo(p);
      const amount = Number(p.netAmount) || 0;
      totalInward += amount;
      totalPaid += Number(payInfo.paidAmount) || 0;
      totalDue += Number(payInfo.remainingAmount) || 0;
      return [
        p.billNumber,
        p.poNumber || '—',
        p.billDate,
        p.vendorName,
        p.itemsCount,
        fmt(amount),
        fmt(payInfo.paidAmount),
        fmt(payInfo.remainingAmount),
        payInfo.displayStatus,
      ];
    });

    exportToPdf('Inward Purchases & Payment Ledger', activeRestaurant?.name || 'Store', headers, rows, {
      orientation: 'portrait',
      restaurantAddress: activeRestaurant?.address,
      timezone: activeRestaurant?.timezone,
      columns: [
        { header: 'Bill #', weight: 1.15, align: 'left', isBold: true },
        { header: 'PO #', weight: 1.05, align: 'left' },
        { header: 'Date', weight: 1.1, align: 'left' },
        { header: 'Vendor', weight: 1.85, align: 'left', isBold: true },
        { header: 'Items', weight: 0.6, align: 'center' },
        { header: 'Total\nAmount', weight: 1.25, align: 'right', isBold: true },
        { header: 'Paid', weight: 1.2, align: 'right' },
        { header: 'Due', weight: 1.2, align: 'right', isBold: true },
        { header: 'Status', weight: 1.35, align: 'center', isStatusBadge: true },
      ],
      summaryCards: [
        { label: 'Total Invoices', value: String(filteredPurchases.length), accent: 'navy' },
        { label: 'Total Inward Value', value: fmt(totalInward), accent: 'navy' },
        { label: 'Total Paid', value: fmt(totalPaid), accent: 'green' },
        { label: 'Outstanding Due', value: fmt(totalDue), accent: totalDue > 0 ? 'red' : 'green' },
      ],
      totalsRow:
        rows.length > 0
          ? ['', '', '', `TOTAL (${rows.length} Bills)`, '', fmt(totalInward), fmt(totalPaid), fmt(totalDue), '']
          : undefined,
    });
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-white rounded-xl border border-stone-200 p-6 flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-bold text-stone-900 tracking-tight">Inward Purchases & Invoices</h1>
            <Badge variant="neutral" size="sm">
              Weighted Average Costing
            </Badge>
          </div>
          <p className="text-xs text-stone-500 mt-1">
            Receive goods, auto-recalculate average inventory rates, and guard against vendor price hikes.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            id="inward-scan-history-btn"
            type="button"
            onClick={() => setIsScanHistoryOpen(true)}
            className="flex items-center gap-1.5 px-3 py-2 border border-stone-200 hover:bg-stone-50 text-stone-700 rounded-lg text-xs font-semibold"
          >
            <History className="w-3.5 h-3.5" /> Scan History
          </button>
          {canCreateInward && (
            <>
              <button
                id="ai-scan-inward-btn"
                type="button"
                onClick={openAiScanPurchaseModal}
                className="flex items-center gap-1.5 px-4 py-2 bg-[#0D2149] hover:bg-[#16346e] text-white rounded-lg text-xs font-semibold shadow-2xs transition-colors"
              >
                <Sparkles className="w-4 h-4 text-[#FF5A1F]" /> Scan Invoice (AI)
              </button>
              <button
                id="new-purchase-btn"
                onClick={openNewPurchaseModal}
                className="flex items-center gap-1.5 px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-semibold shadow-2xs transition-colors"
              >
                <Plus className="w-4 h-4" /> Record Inward Bill
              </button>
            </>
          )}
          <button
            onClick={handleExportCsv}
            className="flex items-center gap-1 px-3 py-2 border border-stone-200 hover:bg-stone-50 text-stone-700 rounded-lg text-xs font-semibold"
          >
            <Download className="w-3.5 h-3.5" /> CSV
          </button>
          <button
            onClick={handleExportPdf}
            className="flex items-center gap-1 px-3 py-2 border border-stone-200 hover:bg-stone-50 text-stone-700 rounded-lg text-xs font-semibold"
          >
            <FileText className="w-3.5 h-3.5" /> PDF
          </button>
        </div>
      </div>

      {/* Filter Toolbar */}
      <div className="bg-white rounded-xl border border-stone-200 p-4 flex flex-col md:flex-row items-center gap-3">
        <div className="relative flex-1 w-full">
          <Search className="w-4 h-4 absolute left-3 top-2.5 text-stone-400" />
          <input
            id="purchase-search-input"
            type="text"
            placeholder="Search by bill number or vendor..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-9 pr-3 py-1.5 text-xs border border-stone-200 rounded-lg focus:outline-none focus:border-amber-500"
          />
        </div>

        <select
          value={filterVendorId}
          onChange={(e) => setFilterVendorId(e.target.value)}
          className="px-3 py-1.5 text-xs border border-stone-200 rounded-lg bg-white focus:outline-none focus:border-amber-500 text-stone-700 w-full md:w-auto"
        >
          <option value="ALL">All Vendors</option>
          {vendors.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </div>

      {/* Purchases List */}
      <div className="bg-white rounded-xl border border-stone-200 overflow-hidden shadow-2xs">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs text-stone-600">
            <thead className="bg-stone-50 border-b border-stone-200 text-[11px] font-bold text-stone-700 uppercase tracking-wider">
              <tr>
                <th className="py-3 px-4">Bill Number</th>
                <th className="py-3 px-4">PO Number</th>
                <th className="py-3 px-4">Bill Date</th>
                <th className="py-3 px-4">Vendor</th>
                <th className="py-3 px-4">Items Included</th>
                <th className="py-3 px-4 text-right">Total Amount</th>
                <th className="py-3 px-4">Payment Status</th>
                <th className="py-3 px-4">Safeguard Override</th>
                <th className="py-3 px-4">Recorded By</th>
                <th className="py-3 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100">
              {loading ? (
                <tr>
                  <td colSpan={10} className="py-10 text-center text-stone-400">
                    Loading purchases...
                  </td>
                </tr>
              ) : filteredPurchases.length === 0 ? (
                <tr>
                  <td colSpan={10} className="py-12 text-center text-stone-400">
                    No inward purchase bills recorded yet.
                  </td>
                </tr>
              ) : (
                filteredPurchases.map((p) => {
                  const payInfo = getPurchasePaymentInfo(p);
                  return (
                    <tr key={p.id} className="hover:bg-stone-50/60 transition-colors">
                      <td className="py-3 px-4 font-bold text-stone-900 font-mono">
                        <div className="flex flex-col">
                          <span>{p.billNumber}</span>
                          {p.invoiceImageUrl && (
                            <a
                              href={p.invoiceImageUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="text-[10px] text-amber-600 hover:underline inline-flex items-center gap-0.5 mt-0.5"
                            >
                              View Bill Photo
                            </a>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        {p.poNumber ? (
                          <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-mono font-medium bg-sky-50 text-sky-700 border border-sky-200">
                            {p.poNumber}
                          </span>
                        ) : (
                          <span className="text-stone-400 text-[11px]">Direct</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-stone-600">{p.billDate}</td>
                      <td className="py-3 px-4 font-semibold text-stone-800">{p.vendorName}</td>
                      <td className="py-3 px-4 text-stone-600">
                        {p.items?.map((i) => `${i.itemName} (${i.quantity} ${i.unit})`).join(', ') || `${p.itemsCount} items`}
                      </td>
                      <td className="py-3 px-4 text-right font-bold text-stone-900">
                        {currencySymbol}{(Number(p.netAmount) || 0).toFixed(2)}
                      </td>
                      <td className="py-3 px-4">
                        <div className="flex flex-col items-start gap-0.5">
                          <Badge variant={payInfo.badgeVariant} size="sm">
                            {payInfo.displayStatus}
                          </Badge>
                          {payInfo.status === 'PARTIALLY_PAID' && (
                            <span className="text-[10px] text-amber-700 font-mono">
                              Paid: {currencySymbol}{payInfo.paidAmount.toFixed(2)} · Due: {currencySymbol}{payInfo.remainingAmount.toFixed(2)}
                            </span>
                          )}
                          {payInfo.status === 'UNPAID' && (
                            <span className="text-[10px] text-stone-500 font-mono">
                              Due: {currencySymbol}{payInfo.remainingAmount.toFixed(2)}
                            </span>
                          )}
                          {payInfo.status === 'PAID' && (
                            <span className="text-[10px] text-emerald-600 font-mono">
                              Settled ({currencySymbol}{payInfo.paidAmount.toFixed(2)})
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        {p.isOverride ? (
                          <span className="text-[11px] text-amber-700 font-medium">
                            Override: {p.overrideReason}
                          </span>
                        ) : (
                          <span className="text-stone-400 text-[11px]">Normal</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-stone-500 text-[11px]">{p.recordedByName}</td>
                      <td className="py-3 px-4 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setViewingPurchase(p)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold bg-stone-50 text-stone-700 hover:bg-stone-100 rounded-md border border-stone-200 transition-colors"
                            title="View Inward Purchase Details"
                          >
                            <Eye className="w-3 h-3" /> Details
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              exportInwardPurchaseBillPdf(
                                p,
                                activeRestaurant?.name || 'Restaurant',
                                currencySymbol,
                                activeRestaurant?.address,
                                activeRestaurant?.timezone
                              )
                            }
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold bg-stone-50 text-stone-700 hover:bg-stone-100 rounded-md border border-stone-200 transition-colors"
                            title="Download Inward Purchase PDF"
                          >
                            <Printer className="w-3 h-3" /> PDF
                          </button>
                          {payInfo.status !== 'PAID' ? (
                            canManageVendorPayments ? (
                              <button
                                id={`pay-bill-${p.billNumber}`}
                                onClick={() => openPayModal(p)}
                                className="px-2.5 py-1 text-[11px] font-semibold bg-emerald-50 text-emerald-700 hover:bg-emerald-100 rounded-md border border-emerald-200 transition-colors"
                              >
                                Pay Bill
                              </button>
                            ) : (
                              <span className="text-[11px] text-amber-700 font-medium px-1">Due</span>
                            )
                          ) : (
                            <span className="text-[11px] text-emerald-700 font-medium px-1">Paid</span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Record Inward Bill Modal */}
      <Modal
        id="record-inward-purchase-modal"
        isOpen={isModalOpen}
        onClose={handleClosePurchaseModal}
        title="Record Inward Purchase Bill"
        subtitle="Supports stock inward (WAC update), Bill Record Only items, custom items & custom invoice dates"
        maxWidth="3xl"
      >
        <form onSubmit={handleSubmitPurchase} className="space-y-4">
          {/* AI Invoice Auto-Scan & Attachment Bar */}
          <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-bold text-stone-900">
                  AI Invoice Auto-Fill &amp; Original Bill Attachment
                </span>
                {aiScanUsed && (
                  <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                    AI Extracted{overallDiscountAmount > 0 ? ` · Overall Disc ${currencySymbol}${overallDiscountAmount.toFixed(2)}` : ''}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-stone-500">
                Upload a PDF, pick a gallery photo, or snap with camera — original bill is archived in Bill Records.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <input
                ref={manualAttachmentInputRef}
                type="file"
                accept="application/pdf,image/*"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (!file) return;
                  setInvoiceAttachmentFile(file);
                  setInvoiceAttachmentPreview(URL.createObjectURL(file));
                }}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => manualAttachmentInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white border border-stone-300 hover:bg-stone-100 text-xs font-semibold text-stone-700"
              >
                <Camera className="w-3.5 h-3.5" />
                {invoiceAttachmentFile ? 'Change File' : 'Attach PDF / Photo'}
              </button>
              <button
                id="modal-ai-scan-invoice-btn"
                type="button"
                onClick={() => setIsAiInvoiceScannerOpen(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-[#0D2149] hover:bg-[#16346e] text-white text-xs font-bold shadow-2xs"
              >
                <Sparkles className="w-3.5 h-3.5 text-[#FF5A1F]" />
                Scan Invoice with AI
              </button>
            </div>
          </div>

          {invoiceAttachmentFile && (
            <div className="px-3 py-2 rounded-lg bg-white border border-stone-200 flex items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                {invoiceAttachmentPreview &&
                !String(invoiceAttachmentFile.type || '').toLowerCase().includes('pdf') &&
                !invoiceAttachmentFile.name.toLowerCase().endsWith('.pdf') ? (
                  <img
                    src={invoiceAttachmentPreview}
                    alt="Attached Bill"
                    className="w-8 h-8 object-cover rounded border border-stone-300 shrink-0"
                  />
                ) : (
                  <FileText className="w-4 h-4 text-amber-600 shrink-0" />
                )}
                <span className="font-mono text-stone-800 truncate">{invoiceAttachmentFile.name}</span>
                <span className="text-[10px] text-emerald-700 font-semibold shrink-0">
                  Attached (saved with bill)
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setInvoiceAttachmentFile(null);
                  setInvoiceAttachmentPreview(null);
                }}
                className="inline-flex items-center gap-1 text-rose-600 hover:underline text-[11px] font-semibold shrink-0"
              >
                <X className="w-3 h-3" /> Remove
              </button>
            </div>
          )}

          {duplicateBillMatch.isDuplicate && (
            <div className="p-3 bg-rose-50 border border-rose-300 text-xs text-rose-900 rounded-lg flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{duplicateBillMatch.reason}</span>
            </div>
          )}

          {formError && (
            <div className="p-3 bg-rose-50 border border-rose-200 text-xs text-rose-800 rounded-lg flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{formError}</span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                Vendor *
              </label>
              <select
                required
                value={selectedVendorId}
                onChange={(e) => setSelectedVendorId(e.target.value)}
                className="w-full min-h-[44px] sm:min-h-[36px] px-3 py-2 text-base sm:text-xs border border-stone-300 rounded-lg bg-white"
              >
                {vendors.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                Bill / Invoice Number *
              </label>
              <input
                type="text"
                required
                placeholder="e.g. INV-88219"
                value={billNumber}
                onChange={(e) => setBillNumber(e.target.value)}
                className="w-full min-h-[44px] sm:min-h-[36px] px-3 py-2 text-base sm:text-xs border border-stone-300 rounded-lg focus:outline-none focus:border-amber-500 font-mono"
              />
            </div>
            <div>
              <label
                htmlFor="inward-invoice-date-input"
                className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1"
              >
                Invoice Date *
              </label>
              <input
                id="inward-invoice-date-input"
                type="date"
                required
                value={billDate}
                onChange={(e) => setBillDate(e.target.value)}
                className="w-full min-h-[44px] sm:min-h-[36px] px-3 py-2 text-base sm:text-xs border border-stone-300 rounded-lg focus:outline-none focus:border-amber-500"
              />
              <span className="text-[10px] text-stone-400 mt-0.5 block">
                Stored separately from system entry timestamp
              </span>
            </div>
          </div>

          {/* Line Items Table */}
          <div className="border border-stone-200 rounded-xl overflow-hidden mt-4">
            <div className="p-3 bg-stone-50 border-b border-stone-200 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 flex-wrap">
                <h4 className="text-xs font-bold text-stone-800 uppercase tracking-wider">
                  Bill Items ({rows.length})
                </h4>
                <span className="hidden sm:inline text-[11px] text-stone-400">
                  · {activeItems.length} inventory items available
                </span>
                <SupplyTypeSelector
                  value={supplyType}
                  onChange={setSupplyType}
                  compact
                  idPrefix="inward-supply"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  id="inward-scan-barcode-btn"
                  type="button"
                  onClick={() => {
                    unlockScannerAudio();
                    primeCameraStreamFromUserGesture(true);
                    setInwardScannerFeedback(null);
                    setIsInwardScannerOpen(true);
                  }}
                  className="flex items-center gap-1.5 px-3 py-2 sm:py-1.5 rounded-lg bg-[#0D2149] hover:bg-[#16346e] text-white text-xs font-bold transition-colors whitespace-nowrap shadow-xs"
                >
                  <ScanBarcode className="w-3.5 h-3.5 text-[#FF5A1F]" /> Scan Item Barcode
                </button>
                <button
                  id="inward-add-custom-item-btn"
                  type="button"
                  onClick={addCustomRow}
                  className="flex items-center gap-1 px-2.5 py-2 sm:py-1.5 rounded-lg bg-white hover:bg-stone-100 border border-stone-300 text-xs text-stone-800 font-semibold transition-colors whitespace-nowrap"
                >
                  <PackagePlus className="w-3.5 h-3.5 text-amber-600" /> + Add Custom Item
                </button>
                <button
                  id="inward-add-another-item-btn"
                  type="button"
                  onClick={addRow}
                  className="flex items-center gap-1 px-2.5 py-2 sm:py-1.5 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-200 text-xs text-amber-800 font-bold transition-colors whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" /> Add Inventory Item
                </button>
              </div>
            </div>

            <div className="p-3 space-y-3 max-h-[26rem] overflow-y-auto overscroll-contain">
              {rows.map((row, idx) => {
                const analyzed = analyzedRows[idx];
                const selectedItemObj = row.itemId ? itemsById.get(row.itemId) : undefined;
                const duplicateCustomMatch =
                  row.isCustomItem && (row.customName || '').trim()
                    ? findMatchingInventoryItemByName(row.customName || '', items)
                    : null;
                const isCustomUnitKnown = COMMON_INWARD_UNITS.includes(row.customUnit || 'Pcs');

                return (
                  <div
                    key={row.rowId}
                    id={`inward-item-row-${row.rowId}`}
                    className={`p-3 rounded-lg border space-y-2.5 text-xs shadow-2xs ${
                      row.stockTreatment === 'BILL_RECORD_ONLY'
                        ? 'border-stone-200 bg-stone-50/50'
                        : 'border-stone-200 bg-white'
                    }`}
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-start sm:items-end">
                      <div className="sm:col-span-5">
                        <div className="flex items-center justify-between gap-1 mb-1">
                          <label
                            htmlFor={
                              row.isCustomItem
                                ? `inward-custom-name-${row.rowId}`
                                : `inward-item-search-${row.rowId}`
                            }
                            className="text-[10px] text-stone-500 font-semibold uppercase"
                          >
                            {row.isCustomItem ? `Custom Item #${idx + 1} *` : `Item #${idx + 1} *`}
                          </label>
                          {row.isCustomItem ? (
                            <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-semibold">
                              Custom Item
                            </span>
                          ) : selectedItemObj ? (
                            <span className="px-1.5 py-0.5 rounded bg-stone-100 text-stone-700 font-mono text-[10px] font-bold uppercase">
                              UOM: {selectedItemObj.unit}
                            </span>
                          ) : null}
                        </div>

                        {row.isCustomItem ? (
                          <div className="space-y-1.5">
                            <input
                              id={`inward-custom-name-${row.rowId}`}
                              type="text"
                              placeholder="Enter custom item name (e.g. Disposables, Ice, Cylinder)"
                              value={row.customName || ''}
                              onChange={(e) =>
                                updateCustomRowField(row.rowId, 'customName', e.target.value)
                              }
                              className="w-full min-h-[42px] sm:min-h-[34px] px-2.5 py-1.5 text-base sm:text-xs font-medium rounded-lg border border-stone-300 bg-white text-stone-900 placeholder:text-stone-400 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500"
                            />
                            <div className="grid grid-cols-2 gap-1.5">
                              <select
                                aria-label={`Unit for custom item ${idx + 1}`}
                                value={isCustomUnitKnown ? row.customUnit || 'Pcs' : '__CUSTOM__'}
                                onChange={(e) => {
                                  if (e.target.value === '__CUSTOM__') {
                                    updateCustomRowField(row.rowId, 'customUnit', '');
                                  } else {
                                    updateCustomRowField(row.rowId, 'customUnit', e.target.value);
                                  }
                                }}
                                className="w-full min-h-[38px] sm:min-h-[30px] px-2 py-1 text-xs border border-stone-300 rounded-lg bg-white text-stone-800"
                              >
                                {COMMON_INWARD_UNITS.map((u) => (
                                  <option key={u} value={u}>
                                    UOM: {u}
                                  </option>
                                ))}
                                <option value="__CUSTOM__">Custom UOM...</option>
                              </select>

                              {!isCustomUnitKnown ? (
                                <input
                                  type="text"
                                  placeholder="Unit (e.g. Set)"
                                  value={row.customUnit || ''}
                                  onChange={(e) =>
                                    updateCustomRowField(row.rowId, 'customUnit', e.target.value)
                                  }
                                  className="w-full min-h-[38px] sm:min-h-[30px] px-2 py-1 text-xs border border-stone-300 rounded-lg bg-white text-stone-800"
                                />
                              ) : (
                                <input
                                  type="text"
                                  placeholder="Category (e.g. Packaging)"
                                  value={row.customCategory || ''}
                                  onChange={(e) =>
                                    updateCustomRowField(row.rowId, 'customCategory', e.target.value)
                                  }
                                  className="w-full min-h-[38px] sm:min-h-[30px] px-2 py-1 text-xs border border-stone-300 rounded-lg bg-white text-stone-700"
                                />
                              )}
                            </div>
                          </div>
                        ) : (
                          <InwardItemSearchSelector
                            rowId={row.rowId}
                            items={activeItems}
                            loading={itemsLoading}
                            selectedItemId={row.itemId}
                            duplicateItemIds={selectedRowItemIds}
                            currencySymbol={currencySymbol}
                            onSelectItem={handleSelectRowItem}
                          />
                        )}
                      </div>

                      <div className="grid grid-cols-2 sm:contents gap-2.5">
                        <div className="sm:col-span-2">
                          <label className="text-[10px] text-stone-500 font-semibold uppercase block mb-1">
                            Qty (
                            {row.isCustomItem
                              ? row.customUnit || 'Unit'
                              : selectedItemObj
                              ? selectedItemObj.unit
                              : 'UOM'}
                            )
                          </label>
                          <input
                            type="number"
                            inputMode="decimal"
                            min={0.01}
                            step="any"
                            value={row.quantity}
                            onChange={(e) =>
                              updateRowNumericField(row.rowId, 'quantity', Number(e.target.value))
                            }
                            className="w-full min-h-[42px] sm:min-h-[34px] px-2.5 py-1.5 border border-stone-300 rounded-lg text-base sm:text-xs font-bold bg-white focus:outline-none focus:border-amber-500"
                          />
                        </div>

                        <div className="sm:col-span-2">
                          <label className="text-[10px] text-stone-500 font-semibold uppercase block mb-1">
                            Actual Rate ({currencySymbol})
                          </label>
                          <input
                            type="number"
                            inputMode="decimal"
                            min={0}
                            step="any"
                            value={row.rate}
                            onChange={(e) =>
                              updateRowNumericField(row.rowId, 'rate', Number(e.target.value))
                            }
                            className="w-full min-h-[42px] sm:min-h-[34px] px-2.5 py-1.5 border border-stone-300 rounded-lg text-base sm:text-xs font-bold bg-white focus:outline-none focus:border-amber-500"
                          />
                        </div>
                      </div>

                      <div className="flex items-center justify-between sm:contents pt-1 sm:pt-0 border-t sm:border-t-0 border-stone-100">
                        <div className="sm:col-span-2 sm:text-right">
                          <label className="text-[10px] text-stone-500 font-semibold uppercase block mb-0.5 sm:mb-1">
                            Line Amount
                          </label>
                          <span className="font-bold text-stone-900 font-mono tabular-nums block py-1 sm:py-1.5 text-sm sm:text-xs">
                            {currencySymbol}{analyzed.total.toFixed(2)}
                          </span>
                        </div>

                        <div className="sm:col-span-1 flex justify-end">
                          <button
                            type="button"
                            aria-label={`Remove row ${idx + 1}`}
                            onClick={() => removeRowById(row.rowId)}
                            className="p-2 sm:p-1.5 text-stone-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Package Conversion / Barcode Scan Pill + Quick +1 Pack */}
                    {(row.scannedBarcode ||
                      (selectedItemObj && Number(selectedItemObj.packageConversionFactor || 1) > 1)) && (
                      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-indigo-50/70 border border-indigo-200 text-[11px] text-indigo-900">
                        <div className="flex flex-wrap items-center gap-2">
                          <ScanBarcode className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                          {(row.scannedBarcode || row.customBarcode) && (
                            <span className="font-mono font-bold">
                              {row.scannedBarcode || row.customBarcode}
                            </span>
                          )}
                          <span className="font-semibold">
                            {formatPackConversionSummary({
                              packageUnitLabel:
                                row.packageUnitLabel ||
                                selectedItemObj?.packageUnitLabel ||
                                selectedItemObj?.unit ||
                                row.customUnit ||
                                'pack',
                              conversionFactor:
                                row.packageConversionFactor ||
                                selectedItemObj?.packageConversionFactor ||
                                1,
                              baseUnit: selectedItemObj?.unit || row.customUnit || 'unit',
                            })}
                          </span>
                          {row.scannedPackCount && (
                            <span className="px-1.5 py-0.5 rounded bg-white border border-indigo-200 font-bold text-indigo-800">
                              {row.scannedPackCount}{' '}
                              {row.packageUnitLabel || selectedItemObj?.packageUnitLabel || 'pack'} ={' '}
                              {row.quantity}{' '}
                              {selectedItemObj?.unit || row.customUnit || 'unit'}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            const conv = Math.max(
                              0.001,
                              Number(
                                row.packageConversionFactor ||
                                  selectedItemObj?.packageConversionFactor ||
                                  1
                              )
                            );
                            setRows((prev) =>
                              prev.map((entry) =>
                                entry.rowId === row.rowId
                                  ? {
                                      ...entry,
                                      scannedPackCount: (entry.scannedPackCount || 0) + 1,
                                      quantity: Number((Number(entry.quantity || 0) + conv).toFixed(4)),
                                      packageConversionFactor: conv,
                                      packageUnitLabel:
                                        entry.packageUnitLabel ||
                                        selectedItemObj?.packageUnitLabel ||
                                        selectedItemObj?.unit,
                                    }
                                  : entry
                              )
                            );
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-[10px]"
                        >
                          <PlusCircle className="w-3 h-3" /> +1{' '}
                          {row.packageUnitLabel || selectedItemObj?.packageUnitLabel || 'pack'}
                        </button>
                      </div>
                    )}

                    {/* Per-Item Unified GST & Discount Controls */}
                    <ItemTaxDiscountControls
                      idPrefix={`inward-row-${row.rowId}`}
                      currencySymbol={currencySymbol}
                      supplyType={supplyType}
                      values={{
                        discountEnabled: row.discountEnabled,
                        discountType: row.discountType,
                        discountValue: row.discountValue,
                        gstEnabled: row.gstEnabled,
                        gstPercent: row.gstPercent,
                        hsnSac: row.hsnSac,
                      }}
                      computed={computedRowTaxDiscounts[idx]}
                      onChange={(patch) => updateRowTaxDiscount(row.rowId, patch)}
                    />

                    {/* Per-Item Stock Treatment Toggle */}
                    <div className="pt-2 border-t border-stone-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-stone-500">
                        Stock Treatment:
                      </span>
                      <div className="inline-flex rounded-lg border border-stone-200 bg-stone-100/80 p-0.5 self-start sm:self-auto">
                        <button
                          type="button"
                          id={`treatment-stock-${row.rowId}`}
                          onClick={() => updateRowStockTreatment(row.rowId, 'ADD_TO_INVENTORY')}
                          className={`px-2.5 py-1.5 sm:py-1 rounded-md text-[11px] font-semibold transition-colors whitespace-nowrap ${
                            row.stockTreatment === 'ADD_TO_INVENTORY'
                              ? 'bg-white text-emerald-800 shadow-2xs border border-emerald-200'
                              : 'text-stone-600 hover:text-stone-900'
                          }`}
                        >
                          Add to Inventory
                        </button>
                        <button
                          type="button"
                          id={`treatment-bill-only-${row.rowId}`}
                          onClick={() => updateRowStockTreatment(row.rowId, 'BILL_RECORD_ONLY')}
                          className={`px-2.5 py-1.5 sm:py-1 rounded-md text-[11px] font-semibold transition-colors whitespace-nowrap ${
                            row.stockTreatment === 'BILL_RECORD_ONLY'
                              ? 'bg-white text-stone-900 shadow-2xs border border-stone-300'
                              : 'text-stone-600 hover:text-stone-900'
                          }`}
                        >
                          Bill Record Only (Do Not Add to Stock)
                        </button>
                      </div>
                    </div>

                    {row.stockTreatment === 'BILL_RECORD_ONLY' && (
                      <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-stone-100 border border-stone-200 text-stone-700 text-[11px]">
                        <Receipt className="w-3.5 h-3.5 shrink-0 text-stone-500" />
                        <span>
                          Recorded in vendor bill &amp; Bill Records only — inventory stock quantity and WAC will not change.
                        </span>
                      </div>
                    )}

                    {/* Duplicate Inventory Match Warning on Custom Item */}
                    {duplicateCustomMatch && (
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-2.5 py-2 rounded bg-amber-50 border border-amber-300 text-amber-900 text-[11px]">
                        <div className="flex items-start gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-600 mt-0.5" />
                          <span>
                            Matches existing inventory item <strong>{duplicateCustomMatch.name} ({duplicateCustomMatch.unit})</strong>. Use the existing item to avoid duplicates.
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleSwitchCustomRowToExisting(row.rowId, duplicateCustomMatch)}
                          className="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-700 text-white font-semibold whitespace-nowrap self-start sm:self-auto"
                        >
                          Switch to existing item
                        </button>
                      </div>
                    )}

                    {/* AI Price Guard Banner for this row (stock items only) */}
                    {analyzed.isPriceHike && (
                      <div className="flex items-center gap-1.5 px-2.5 py-1 rounded bg-rose-50 border border-rose-200 text-rose-800 text-[11px]">
                        <TrendingUp className="w-3.5 h-3.5 shrink-0 text-rose-600" />
                        <span>
                          <strong>AI Price Guard:</strong> Rate increased by {currencySymbol}{analyzed.priceHikeAbsolute} ({analyzed.priceHikePercent}%) from last rate of {currencySymbol}{analyzed.previousRate}.
                        </span>
                      </div>
                    )}

                    {/* Purchase Protection Warning if above target (stock items only) */}
                    {analyzed.isAboveTarget && (
                      <div className="flex items-center gap-1.5 px-2.5 py-1 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[11px]">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-600" />
                        <span>
                          <strong>Purchase Protection:</strong> Current stock ({analyzed.currentStock} {analyzed.unit}) is already above maximum target threshold. Recommended purchase is 0.
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Unified Bill Total Summary with GST, Discount & Round Off */}
            <div className="p-3 bg-stone-50 border-t border-stone-200">
              <PurchaseTotalsSummaryCard
                title="Inward Bill Summary"
                finalTotalLabel="Final Bill Total"
                totals={inwardTotals}
                currencySymbol={currencySymbol}
                editableRoundOff
                onRoundOffModeChange={setRoundOffMode}
                onManualRoundOffChange={setManualRoundOff}
                extraTopRows={
                  nonStockItemsSubtotal > 0
                    ? [
                        {
                          label: 'Stock Purchases (To Inventory)',
                          value: `${currencySymbol}${stockItemsSubtotal.toFixed(2)}`,
                          tone: 'emerald',
                        },
                        {
                          label: 'Non-Stock (Bill Record Only)',
                          value: `${currencySymbol}${nonStockItemsSubtotal.toFixed(2)}`,
                        },
                      ]
                    : undefined
                }
              />
            </div>
          </div>

          {/* Purchase Protection Override Checkbox (Mandatory if above target) */}
          {hasAboveTargetItems && (
            <div className="p-4 rounded-xl border border-amber-300 bg-amber-50/70 space-y-3">
              <div className="flex items-start gap-2.5">
                <input
                  id="override-checkbox"
                  type="checkbox"
                  checked={isOverride}
                  onChange={(e) => setIsOverride(e.target.checked)}
                  className="mt-0.5 rounded text-amber-600 focus:ring-amber-500"
                />
                <label htmlFor="override-checkbox" className="text-xs font-bold text-amber-900">
                  Override Purchase Safeguard Warning
                </label>
              </div>
              <p className="text-[11px] text-amber-800">
                You are purchasing stock that exceeds the target buffer. To prevent blocked cash, enter a valid operational reason:
              </p>
              {isOverride && (
                <input
                  type="text"
                  required={isOverride}
                  placeholder="e.g. Festival banquet bulk booking / Vendor giving special rate discount"
                  value={overrideReason}
                  onChange={(e) => setOverrideReason(e.target.value)}
                  className="w-full px-3 py-1.5 text-xs border border-amber-300 rounded-lg bg-white text-stone-900 focus:outline-none"
                />
              )}
            </div>
          )}

          <div className="pt-4 flex justify-end gap-2 border-t border-stone-100">
            <button
              type="button"
              onClick={handleClosePurchaseModal}
              className="px-4 py-2 text-xs font-semibold text-stone-600"
            >
              Cancel
            </button>
            <button
              id="confirm-inward-btn"
              type="submit"
              disabled={submitting}
              className="px-5 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold rounded-lg shadow-xs disabled:opacity-50"
            >
              {submitting ? 'Saving Bill...' : 'Confirm & Save Bill'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Explicit Confirmation Prompt before Creating New Inventory Items */}
      {pendingNewInventoryConfirm.isOpen && (
        <Modal
          id="confirm-new-inventory-items-modal"
          isOpen={pendingNewInventoryConfirm.isOpen}
          onClose={() => setPendingNewInventoryConfirm({ isOpen: false, customRows: [] })}
          title="Confirm New Inventory Item Creation"
          subtitle="Review custom items below before creating permanent inventory records in Firestore"
          maxWidth="lg"
        >
          <div className="space-y-4 text-xs">
            <div className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-amber-900 flex items-start gap-2.5">
              <PackagePlus className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold">New inventory item(s) will be created</p>
                <p className="text-[11px] text-amber-800 mt-0.5">
                  These custom items are marked as <strong>Add to Inventory</strong> and do not exist in Current Stock Inventory yet. Confirming will add them to your Inventory Master with opening stock and WAC rate from this bill.
                </p>
              </div>
            </div>

            <div className="border border-stone-200 rounded-xl overflow-hidden divide-y divide-stone-100">
              {pendingNewInventoryConfirm.customRows.map((c) => (
                <div key={c.rowId} className="p-3 flex items-center justify-between gap-3 bg-white">
                  <div>
                    <p className="font-bold text-stone-900">{c.name}</p>
                    <p className="text-[11px] text-stone-500">
                      Category: {c.category} · UOM: {c.unit} · Opening Qty: {c.quantity} {c.unit} @ {currencySymbol}{c.rate.toFixed(2)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="font-mono font-bold text-stone-900">
                      {currencySymbol}{c.total.toFixed(2)}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        updateRowStockTreatment(c.rowId, 'BILL_RECORD_ONLY');
                        setPendingNewInventoryConfirm((prev) => ({
                          ...prev,
                          customRows: prev.customRows.filter((item) => item.rowId !== c.rowId),
                        }));
                      }}
                      className="px-2 py-1 rounded border border-stone-300 text-[11px] text-stone-700 hover:bg-stone-50 font-semibold"
                    >
                      Make Bill Only
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <div className="pt-2 flex flex-wrap justify-end gap-2 border-t border-stone-100">
              <button
                type="button"
                onClick={() => setPendingNewInventoryConfirm({ isOpen: false, customRows: [] })}
                className="px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-100 rounded-lg"
              >
                Back to Edit
              </button>
              <button
                id="confirm-create-new-inventory-btn"
                type="button"
                disabled={submitting}
                onClick={commitPurchaseTransaction}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-lg shadow-xs disabled:opacity-50"
              >
                <Check className="w-3.5 h-3.5" />
                {submitting
                  ? 'Saving Bill...'
                  : pendingNewInventoryConfirm.customRows.length > 0
                  ? 'Confirm & Create Inventory Item(s)'
                  : 'Confirm & Save Bill'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Record Payment against Invoice Modal */}
      {payingPurchase && (
        <Modal
          isOpen={!!payingPurchase}
          onClose={() => setPayingPurchase(null)}
          title={`Record Payment for Bill #${payingPurchase.billNumber}`}
          subtitle={`Vendor: ${payingPurchase.vendorName} · Bill Date: ${payingPurchase.billDate}`}
          maxWidth="lg"
        >
          {(() => {
            const payInfo = getPurchasePaymentInfo(payingPurchase);
            const unlinkedPayments = payments.filter(
              (p) => (!p.purchaseId || p.purchaseId === '') && p.vendorId === payingPurchase.vendorId
            );
            const remainingAfterPay = Math.max(0, payInfo.remainingAmount - (Number(payAmount) || 0));
            const isOverpaying = Number(payAmount) > payInfo.remainingAmount + 0.01;

            return (
              <div className="space-y-4">
                {paymentError && (
                  <div className="p-3 bg-rose-50 border border-rose-200 text-xs text-rose-800 rounded-lg flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                    <span>{paymentError}</span>
                  </div>
                )}

                {/* Invoice Metrics */}
                <div className="grid grid-cols-3 gap-2 bg-stone-50 border border-stone-200 p-3 rounded-xl text-center">
                  <div>
                    <span className="text-[10px] uppercase font-bold text-stone-500 block">Total Bill</span>
                    <span className="text-sm font-bold text-stone-900 font-mono">
                      {currencySymbol}{payingPurchase.netAmount.toFixed(2)}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] uppercase font-bold text-stone-500 block">Already Paid</span>
                    <span className="text-sm font-bold text-emerald-700 font-mono">
                      {currencySymbol}{payInfo.paidAmount.toFixed(2)}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] uppercase font-bold text-stone-500 block">Remaining Due</span>
                    <span className="text-sm font-bold text-rose-700 font-mono">
                      {currencySymbol}{payInfo.remainingAmount.toFixed(2)}
                    </span>
                  </div>
                </div>

                {/* Safe Historical Payment Reconciliation Banner */}
                {unlinkedPayments.length > 0 && (
                  <div className="p-3 bg-amber-50/70 border border-amber-200 rounded-xl space-y-2">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-amber-900">
                      <Info className="w-4 h-4 text-amber-600" />
                      <span>Existing Unlinked Payment Found</span>
                    </div>
                    <p className="text-[11px] text-amber-800">
                      If you already disbursed money to {payingPurchase.vendorName} prior to bill linking, link the payment voucher below instead of paying again:
                    </p>
                    <div className="space-y-1.5">
                      {unlinkedPayments.map((up) => (
                        <div
                          key={up.id}
                          className="flex items-center justify-between p-2 bg-white rounded-lg border border-amber-200 text-xs"
                        >
                          <div>
                            <span className="font-bold text-stone-900 font-mono">
                              {currencySymbol}{up.amount.toFixed(2)}
                            </span>
                            <span className="text-stone-500 text-[11px] ml-2">
                              via {up.paymentMode} ({up.paymentDate || up.createdAt.slice(0, 10)})
                              {up.reference ? ` · Ref: ${up.reference}` : ''}
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={submittingPayment}
                            onClick={() => handleReconcileUnlinkedPayment(up.id, payingPurchase.id)}
                            className="px-2.5 py-1 bg-amber-600 hover:bg-amber-700 text-white rounded text-[11px] font-semibold transition-colors disabled:opacity-50"
                          >
                            Link to Bill #{payingPurchase.billNumber}
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* New Payment Form */}
                <form onSubmit={handleConfirmPayment} className="space-y-4 pt-1">
                  <div>
                    <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                      Payment Amount ({currencySymbol}) *
                    </label>
                    <input
                      type="number"
                      min={0.01}
                      max={payInfo.remainingAmount}
                      step="any"
                      required
                      value={payAmount}
                      onChange={(e) => setPayAmount(Number(e.target.value))}
                      className={`w-full px-3 py-2 text-xs border rounded-lg font-bold text-stone-900 focus:outline-none ${
                        isOverpaying
                          ? 'border-rose-400 bg-rose-50/40 focus:border-rose-500'
                          : 'border-stone-300 focus:border-amber-500'
                      }`}
                    />
                    <div className="mt-1.5 flex items-center justify-between text-[11px]">
                      {isOverpaying ? (
                        <span className="text-rose-600 font-semibold">
                          Payment exceeds remaining due of {currencySymbol}{payInfo.remainingAmount.toFixed(2)}
                        </span>
                      ) : (
                        <span className="text-stone-500">
                          Balance after payment:{' '}
                          <strong className="text-stone-800 font-mono">
                            {currencySymbol}{remainingAfterPay.toFixed(2)}
                          </strong>{' '}
                          · Status will become:{' '}
                          <strong className={remainingAfterPay <= 0.01 ? 'text-emerald-700' : 'text-amber-700'}>
                            {remainingAfterPay <= 0.01 ? 'PAID' : 'PARTIALLY PAID'}
                          </strong>
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => setPayAmount(payInfo.remainingAmount)}
                        className="text-amber-700 hover:text-amber-800 font-semibold underline text-[11px]"
                      >
                        Pay Full Due ({currencySymbol}{payInfo.remainingAmount.toFixed(2)})
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                        Payment Mode
                      </label>
                      <select
                        value={payMode}
                        onChange={(e) => setPayMode(e.target.value as PaymentMode)}
                        className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg bg-white"
                      >
                        <option value="BANK_TRANSFER">Bank NEFT / RTGS</option>
                        <option value="UPI">UPI / GPay / PhonePe</option>
                        <option value="CASH">Cash</option>
                        <option value="CHEQUE">Cheque</option>
                        <option value="CARD">Card</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                        Payment Date
                      </label>
                      <input
                        type="date"
                        required
                        value={payDate}
                        onChange={(e) => setPayDate(e.target.value)}
                        className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                        Transaction / Reference #
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. UTR-9988221 / CHQ-10492"
                        value={payReference}
                        onChange={(e) => setPayReference(e.target.value)}
                        className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg font-mono focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                        Payment Notes
                      </label>
                      <input
                        type="text"
                        placeholder="e.g. Settle bill 90"
                        value={payNotes}
                        onChange={(e) => setPayNotes(e.target.value)}
                        className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg"
                      />
                    </div>
                  </div>

                  <div className="pt-3 flex justify-end gap-2 border-t border-stone-100">
                    <button
                      type="button"
                      onClick={() => setPayingPurchase(null)}
                      className="px-4 py-2 text-xs font-semibold text-stone-600"
                    >
                      Cancel
                    </button>
                    <button
                      id="confirm-invoice-payment-btn"
                      type="submit"
                      disabled={submittingPayment || payAmount <= 0 || isOverpaying}
                      className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-lg shadow-xs disabled:opacity-50 transition-colors"
                    >
                      {submittingPayment ? 'Recording Payment...' : 'Confirm Payment Voucher'}
                    </button>
                  </div>
                </form>
              </div>
            );
          })()}
        </Modal>
      )}

      {/* Inward Purchase Details Modal (Preserves Stock Treatment & Historical Tax Compatibility) */}
      {viewingPurchase && (
        <Modal
          isOpen={!!viewingPurchase}
          onClose={() => {
            setViewingPurchase(null);
            setShowPurchaseAttachmentPreview(false);
          }}
          title={`Purchase Bill Details — Bill #${viewingPurchase.billNumber}`}
          subtitle={`Supplier: ${viewingPurchase.vendorName} · Invoice Date: ${viewingPurchase.billDate}`}
          maxWidth="2xl"
        >
          {(() => {
            const itemsList = viewingPurchase.items || [];
            const breakdown = computeBillFinancialBreakdown(viewingPurchase);
            const billSupplyType: GstSupplyType =
              viewingPurchase.supplyType === 'INTER_STATE' ? 'INTER_STATE' : 'INTRA_STATE';
            const showTax =
              breakdown.taxAmount > 0 ||
              itemsList.some((it) => (Number(it.gstPercent ?? it.taxPercent) || 0) > 0);
            const showDiscount =
              Number(viewingPurchase.totalDiscount || 0) > 0 ||
              itemsList.some((it) => (Number(it.discountAmount) || 0) > 0);
            const source = resolveBillSource(viewingPurchase);
            const receivedDateText = viewingPurchase.createdAt
              ? new Date(viewingPurchase.createdAt).toLocaleString('en-IN')
              : viewingPurchase.billDate;

            return (
              <div className="space-y-4 text-xs">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3.5 bg-stone-50 rounded-xl border border-stone-200">
                  <div>
                    <span className="text-[10px] font-bold uppercase text-stone-500 block">Supplier</span>
                    <span className="font-semibold text-stone-900">{viewingPurchase.vendorName}</span>
                  </div>
                  <div>
                    <span className="text-[10px] font-bold uppercase text-stone-500 block">Bill / Invoice #</span>
                    <span className="font-mono font-bold text-stone-900">{viewingPurchase.billNumber}</span>
                    <span className="block text-[10px] text-stone-500">
                      {source === 'PURCHASE_ORDER'
                        ? `PO: ${viewingPurchase.poNumber || 'Yes'}`
                        : 'Purchase Inward'}
                    </span>
                  </div>
                  <div>
                    <span className="text-[10px] font-bold uppercase text-stone-500 block">Invoice Date</span>
                    <span className="font-medium text-stone-800">{viewingPurchase.billDate}</span>
                  </div>
                  <div>
                    <span className="text-[10px] font-bold uppercase text-stone-500 block">Entry Date</span>
                    <span className="font-medium text-stone-800">{receivedDateText}</span>
                  </div>
                </div>

                <div className="border border-stone-200 rounded-xl overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs text-stone-600">
                      <thead className="bg-stone-50 border-b border-stone-200 text-[10px] uppercase font-bold text-stone-500">
                        <tr>
                          <th className="py-2.5 px-3">Item</th>
                          <th className="py-2.5 px-3">Treatment</th>
                          <th className="py-2.5 px-3 text-right">Qty</th>
                          <th className="py-2.5 px-3 text-center">UOM</th>
                          <th className="py-2.5 px-3 text-right">Rate</th>
                          {showDiscount && <th className="py-2.5 px-3 text-right">Disc</th>}
                          {showTax && <th className="py-2.5 px-3 text-right">GST</th>}
                          <th className="py-2.5 px-3 text-right">Final</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-stone-100">
                        {itemsList.length === 0 ? (
                          <tr>
                            <td colSpan={6 + (showDiscount ? 1 : 0) + (showTax ? 1 : 0)} className="py-6 text-center text-stone-400">
                              No itemized lines recorded on this bill.
                            </td>
                          </tr>
                        ) : (
                          itemsList.map((item, idx) => {
                            const qty = Number(item.quantity) || 0;
                            const rate = Number(item.purchaseRate ?? item.rate ?? 0) || 0;
                            const resolved = resolveLegacySafeLineTaxDiscount({
                              quantity: qty,
                              rate: rate,
                              supplyType: billSupplyType,
                              discountEnabled: item.discountEnabled,
                              discountType: item.discountType,
                              discountValue: item.discountValue,
                              discountAmount: item.discountAmount,
                              gstEnabled: item.gstEnabled,
                              gstPercent: item.gstPercent ?? item.taxPercent,
                              gstAmount: item.gstAmount ?? item.taxAmount,
                              hsnSac: item.hsnSac,
                              finalAmount: item.finalAmount ?? item.total ?? item.amount,
                            });
                            const treatment = getBillItemStockTreatment(item);
                            return (
                              <tr key={`${item.itemId || idx}-${idx}`} className="hover:bg-stone-50/60">
                                <td className="py-2.5 px-3 font-medium text-stone-900">
                                  <span>{item.itemName}</span>
                                  {resolved.hsnSac && (
                                    <span className="ml-1.5 text-[10px] font-mono text-stone-500">
                                      (HSN {resolved.hsnSac})
                                    </span>
                                  )}
                                  {item.isCustomItem && (
                                    <span className="ml-1.5 text-[10px] text-amber-700 font-semibold">
                                      (Custom)
                                    </span>
                                  )}
                                </td>
                                <td className="py-2.5 px-3 text-[11px]">
                                  <span
                                    className={
                                      treatment === 'BILL_RECORD_ONLY'
                                        ? 'text-stone-600 font-medium'
                                        : 'text-emerald-700 font-semibold'
                                    }
                                  >
                                    {treatment === 'BILL_RECORD_ONLY' ? 'Bill Only' : 'Inventory'}
                                  </span>
                                </td>
                                <td className="py-2.5 px-3 text-right font-bold text-stone-900">{qty}</td>
                                <td className="py-2.5 px-3 text-center text-stone-500">{item.unit}</td>
                                <td className="py-2.5 px-3 text-right font-mono text-stone-700">
                                  {currencySymbol}{rate.toFixed(2)}
                                </td>
                                {showDiscount && (
                                  <td className="py-2.5 px-3 text-right font-mono text-amber-800">
                                    {resolved.discountAmount > 0
                                      ? `-${currencySymbol}${resolved.discountAmount.toFixed(2)}`
                                      : '—'}
                                  </td>
                                )}
                                {showTax && (
                                  <td className="py-2.5 px-3 text-right font-mono text-teal-800">
                                    {resolved.gstPercent > 0
                                      ? `${resolved.gstPercent}% (${currencySymbol}${resolved.gstAmount.toFixed(2)})`
                                      : '0%'}
                                  </td>
                                )}
                                <td className="py-2.5 px-3 text-right font-mono font-bold text-stone-900">
                                  {currencySymbol}{resolved.finalAmount.toFixed(2)}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>

                  <div className="p-3.5 bg-stone-50 border-t border-stone-200 flex flex-col items-end gap-1 font-mono">
                    {breakdown.nonStockSubtotal > 0 && (
                      <>
                        <div className="flex justify-between w-64 text-emerald-800">
                          <span className="font-sans">Stock Purchases:</span>
                          <span className="tabular-nums">{currencySymbol}{breakdown.stockSubtotal.toFixed(2)}</span>
                        </div>
                        <div className="flex justify-between w-64 text-stone-600">
                          <span className="font-sans">Non-Stock (Bill Only):</span>
                          <span className="tabular-nums">{currencySymbol}{breakdown.nonStockSubtotal.toFixed(2)}</span>
                        </div>
                      </>
                    )}
                    {viewingPurchase.grossSubtotal !== undefined && (
                      <div className="flex justify-between w-64 text-stone-600">
                        <span className="font-sans">Gross Subtotal:</span>
                        <span className="tabular-nums">{currencySymbol}{Number(viewingPurchase.grossSubtotal).toFixed(2)}</span>
                      </div>
                    )}
                    {Number(viewingPurchase.totalDiscount || 0) > 0 && (
                      <div className="flex justify-between w-64 text-amber-800">
                        <span className="font-sans">Total Discount:</span>
                        <span className="tabular-nums">-{currencySymbol}{Number(viewingPurchase.totalDiscount).toFixed(2)}</span>
                      </div>
                    )}
                    <div className="flex justify-between w-64 text-stone-800 font-semibold">
                      <span className="font-sans">Taxable / Subtotal:</span>
                      <span className="tabular-nums">
                        {currencySymbol}{(viewingPurchase.taxableValue ?? breakdown.itemsSubtotal).toFixed(2)}
                      </span>
                    </div>
                    {showTax && (
                      billSupplyType === 'INTER_STATE' ? (
                        <div className="flex justify-between w-64 text-teal-800">
                          <span className="font-sans">IGST:</span>
                          <span className="tabular-nums">{currencySymbol}{(viewingPurchase.igstTotal ?? breakdown.taxAmount).toFixed(2)}</span>
                        </div>
                      ) : (
                        <>
                          <div className="flex justify-between w-64 text-teal-800">
                            <span className="font-sans">CGST:</span>
                            <span className="tabular-nums">{currencySymbol}{(viewingPurchase.cgstTotal ?? breakdown.taxAmount / 2).toFixed(2)}</span>
                          </div>
                          <div className="flex justify-between w-64 text-teal-800">
                            <span className="font-sans">SGST:</span>
                            <span className="tabular-nums">{currencySymbol}{(viewingPurchase.sgstTotal ?? breakdown.taxAmount / 2).toFixed(2)}</span>
                          </div>
                        </>
                      )
                    )}
                    {Math.abs(Number(viewingPurchase.roundOff || 0)) > 0.001 && (
                      <div className="flex justify-between w-64 text-stone-600">
                        <span className="font-sans">Round Off:</span>
                        <span className="tabular-nums">
                          {Number(viewingPurchase.roundOff) > 0 ? '+' : ''}
                          {currencySymbol}{Number(viewingPurchase.roundOff).toFixed(2)}
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between w-64 text-stone-900 font-bold text-sm pt-1.5 border-t border-stone-200">
                      <span className="font-sans">Final Total:</span>
                      <span className="tabular-nums">{currencySymbol}{breakdown.grandTotal.toFixed(2)}</span>
                    </div>
                  </div>

                  {(viewingPurchase.invoiceImageUrl || (viewingPurchase as any).billPhotoUrl) && (() => {
                    const attachmentUrl =
                      viewingPurchase.invoiceImageUrl || (viewingPurchase as any).billPhotoUrl || '';
                    const fileName =
                      viewingPurchase.invoiceFileName || `bill_${viewingPurchase.billNumber}`;
                    const isPdf =
                      viewingPurchase.invoiceMimeType === 'application/pdf' ||
                      fileName.toLowerCase().endsWith('.pdf') ||
                      attachmentUrl.toLowerCase().startsWith('data:application/pdf') ||
                      attachmentUrl.toLowerCase().includes('.pdf?');
                    return (
                      <div className="p-3 bg-stone-50 border-t border-stone-200 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-stone-700">
                            Original Supplier Bill ({fileName})
                          </span>
                          <div className="flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() => setShowPurchaseAttachmentPreview((p) => !p)}
                              className="inline-flex items-center gap-1 text-xs font-bold text-[#0D2149] hover:underline"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              {showPurchaseAttachmentPreview ? 'Hide Preview' : 'Preview Bill'}
                            </button>
                            <a
                              href={attachmentUrl}
                              download={fileName}
                              className="inline-flex items-center gap-1.5 text-xs font-bold text-amber-700 hover:underline"
                            >
                              <Download className="w-3.5 h-3.5" /> Download Original Bill
                            </a>
                          </div>
                        </div>
                        {showPurchaseAttachmentPreview && (
                          isPdf ? (
                            <iframe
                              src={attachmentUrl}
                              title="Original Supplier Invoice PDF"
                              className="w-full h-80 rounded-lg border border-stone-200 bg-white"
                            />
                          ) : (
                            <div className="bg-white rounded-lg border border-stone-200 p-2 flex justify-center">
                              <img
                                src={attachmentUrl}
                                alt={fileName}
                                className="max-h-80 w-auto rounded object-contain"
                              />
                            </div>
                          )
                        )}
                      </div>
                    );
                  })()}
                </div>

                <div className="pt-2 flex justify-end gap-2 border-t border-stone-100">
                  <button
                    type="button"
                    onClick={() =>
                      exportInwardPurchaseBillPdf(
                        viewingPurchase,
                        activeRestaurant?.name || 'Restaurant',
                        currencySymbol,
                        activeRestaurant?.address,
                        activeRestaurant?.timezone
                      )
                    }
                    className="flex items-center gap-1.5 px-4 py-2 bg-[#0D2149] hover:bg-[#16336e] text-white text-xs font-semibold rounded-lg transition-colors"
                  >
                    <Printer className="w-3.5 h-3.5" /> Download PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewingPurchase(null)}
                    className="px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-100 rounded-lg"
                  >
                    Close
                  </button>
                </div>
              </div>
            );
          })()}
        </Modal>
      )}

      {/* Mobile Camera Barcode Scanner for Purchase Inward */}
      <MobileBarcodeScannerModal
        isOpen={isInwardScannerOpen}
        title="Scan Inward Stock Barcode"
        subtitle="Scan item barcodes or QR codes to auto-fill purchase rows using package conversion"
        allowContinuousMode
        defaultContinuousMode
        autoIncrementLabel="Auto-increment +1 pack per repeat scan"
        autoIncrementEnabled={inwardAutoAddPack}
        onToggleAutoIncrement={setInwardAutoAddPack}
        feedback={inwardScannerFeedback}
        onClearFeedback={() => setInwardScannerFeedback(null)}
        pendingCountLabel={
          rows.some((r) => r.itemId || (r.isCustomItem && r.customName))
            ? `${rows.filter((r) => r.itemId || (r.isCustomItem && r.customName)).length} bill row(s)`
            : undefined
        }
        onDoneReview={() => setIsInwardScannerOpen(false)}
        onRegisterUnknownCode={
          canRegisterBarcode
            ? (code, fmt) => {
                setIsInwardScannerOpen(false);
                setRegisterUnknownBarcode({ isOpen: true, code, format: fmt });
              }
            : undefined
        }
        onClose={() => setIsInwardScannerOpen(false)}
        onDetected={(ev: ScannedBarcodeEvent) => {
          const lookup = findItemByScannedBarcode(activeItems, ev.code);
          const matched = lookup?.item ?? null;
          if (!matched) {
            setInwardScannerFeedback({
              status: 'UNKNOWN',
              title: 'Unknown Barcode / QR Code',
              detail: `No active inventory item matched "${ev.code}". Register this barcode to add it directly to this bill & Current Stock.`,
              unknownCode: ev.code,
              unknownFormat: ev.format,
            });
            return;
          }

          const conv = Math.max(
            0.001,
            Number(lookup?.conversionFactor ?? matched.packageConversionFactor) || 1
          );
          const packUnit = lookup?.packageUnitLabel || matched.packageUnitLabel || matched.unit;
          const resolvedFormat = lookup?.matchedFormat || matched.barcodeFormat || ev.format;
          const qtyToAdd = computeConvertedStockQuantity(1, conv);
          const defaultRate = getEffectiveCurrentItemRate(matched);

          setRows((prev) => {
            const existingIdx = prev.findIndex(
              (r) => !r.isCustomItem && r.itemId === matched.id && r.stockTreatment === 'ADD_TO_INVENTORY'
            );
            if (existingIdx !== -1) {
              if (!inwardAutoAddPack) {
                return prev;
              }
              return prev.map((r, i) =>
                i === existingIdx
                  ? {
                      ...r,
                      quantity: Number((Number(r.quantity || 0) + qtyToAdd).toFixed(4)),
                      scannedBarcode: ev.code,
                      barcodeFormat: resolvedFormat,
                      scannedPackCount: (r.scannedPackCount || 0) + 1,
                      packageUnitLabel: packUnit,
                      packageConversionFactor: conv,
                    }
                  : r
              );
            }

            const newDraftRow: InwardDraftRow = {
              rowId: createRowId(),
              itemId: matched.id,
              quantity: qtyToAdd,
              rate: defaultRate,
              isRateManuallyEdited: false,
              stockTreatment: 'ADD_TO_INVENTORY',
              isCustomItem: false,
              scannedBarcode: ev.code,
              barcodeFormat: resolvedFormat,
              scannedPackCount: 1,
              packageUnitLabel: packUnit,
              packageConversionFactor: conv,
              discountEnabled: false,
              discountType: 'PERCENT',
              discountValue: 0,
              gstEnabled: false,
              gstPercent: 0,
              hsnSac: '',
            };

            if (prev.length === 1 && !prev[0].itemId && !prev[0].isCustomItem) {
              return [newDraftRow];
            }
            return [...prev, newDraftRow];
          });

          setInwardScannerFeedback({
            status: 'SUCCESS',
            title: `Added: ${matched.name}`,
            detail:
              conv > 1
                ? `+1 ${packUnit} = +${qtyToAdd} ${matched.unit} added to inward bill`
                : `+${qtyToAdd} ${matched.unit} added to inward bill`,
          });
        }}
      />

      {/* Register Unknown Scanned Barcode inside Purchase Inward */}
      <RegisterBarcodeItemModal
        isOpen={Boolean(registerUnknownBarcode?.isOpen)}
        initialBarcode={registerUnknownBarcode?.code || ''}
        initialFormat={registerUnknownBarcode?.format}
        items={items}
        departments={departments}
        vendors={vendors}
        restaurantId={activeRestaurantId || ''}
        currencySymbol={currencySymbol}
        actorUid={user?.uid || ''}
        actorName={userProfile?.name || user?.displayName || 'Staff'}
        actorRole={activeRole}
        actorPermissions={activePermissions}
        mode="INWARD_CALLBACK"
        onClose={() => setRegisterUnknownBarcode(null)}
        onInwardDraftReady={(payload: InwardBarcodeNewItemPayload) => {
          const newCustomRow: InwardDraftRow = {
            rowId: createRowId(),
            itemId: '',
            quantity: payload.convertedQuantity,
            rate: payload.unitRate,
            isRateManuallyEdited: true,
            stockTreatment: 'ADD_TO_INVENTORY',
            isCustomItem: true,
            customName: payload.name,
            customUnit: payload.unit,
            customCategory: payload.category,
            customBarcode: payload.barcode,
            customBarcodeFormat: payload.barcodeFormat,
            customInternalItemCode: payload.internalItemCode,
            customDepartmentId: payload.departmentId,
            customDepartmentName: payload.departmentName,
            customMinStock: payload.minimumStock,
            scannedBarcode: payload.barcode,
            barcodeFormat: payload.barcodeFormat,
            scannedPackCount: payload.scannedPacks,
            packageUnitLabel: payload.packageUnitLabel,
            packageConversionFactor: payload.packageConversionFactor,
            discountEnabled: false,
            discountType: 'PERCENT',
            discountValue: 0,
            gstEnabled: false,
            gstPercent: 0,
            hsnSac: '',
          };
          setRows((prev) =>
            prev.length === 1 && !prev[0].itemId && !prev[0].isCustomItem
              ? [newCustomRow]
              : [...prev, newCustomRow]
          );
          setRegisterUnknownBarcode(null);
        }}
        onLinkedExistingItem={(linked) => {
          const conv = Math.max(0.001, Number(linked.packageConversionFactor) || 1);
          const qtyToAdd = computeConvertedStockQuantity(1, conv);
          const newRow: InwardDraftRow = {
            rowId: createRowId(),
            itemId: linked.id,
            quantity: qtyToAdd,
            rate: getEffectiveCurrentItemRate(linked),
            isRateManuallyEdited: false,
            stockTreatment: 'ADD_TO_INVENTORY',
            isCustomItem: false,
            scannedBarcode: linked.barcode,
            barcodeFormat: linked.barcodeFormat,
            scannedPackCount: 1,
            packageUnitLabel: linked.packageUnitLabel || linked.unit,
            packageConversionFactor: conv,
            discountEnabled: false,
            discountType: 'PERCENT',
            discountValue: 0,
            gstEnabled: false,
            gstPercent: 0,
            hsnSac: '',
          };
          setRows((prev) =>
            prev.length === 1 && !prev[0].itemId && !prev[0].isCustomItem
              ? [newRow]
              : [...prev, newRow]
          );
          setRegisterUnknownBarcode(null);
        }}
      />

      {/* Scan History Audit Modal */}
      <ScanHistoryModal
        isOpen={isScanHistoryOpen}
        restaurantId={activeRestaurantId || ''}
        onClose={() => setIsScanHistoryOpen(false)}
      />

      {/* AI Purchase Invoice Scanner Modal */}
      <AiInvoiceScannerModal
        isOpen={isAiInvoiceScannerOpen}
        mode="PURCHASE_INWARD"
        restaurantId={activeRestaurantId || ''}
        currencySymbol={currencySymbol}
        vendors={vendors}
        items={items}
        purchases={purchases}
        defaultDateKey={getLocalDateKey(new Date(), activeRestaurant?.timezone)}
        onClose={() => setIsAiInvoiceScannerOpen(false)}
        onApply={handleApplyAiScannedBill}
        onAttachFileOnly={(file, previewUrl) => {
          setInvoiceAttachmentFile(file);
          setInvoiceAttachmentPreview(previewUrl);
        }}
      />
    </div>
  );
};
