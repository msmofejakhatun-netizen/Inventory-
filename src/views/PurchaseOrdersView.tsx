import React, { useEffect, useState, useRef } from 'react';
import {
  FileSpreadsheet,
  Plus,
  Printer,
  Trash2,
  Send,
  CheckCircle2,
  AlertTriangle,
  Clock,
  ExternalLink,
  Phone,
  Camera,
  Upload,
  X,
  ArrowRight,
  ShieldAlert,
  HelpCircle,
  Smartphone,
  MessageSquare,
  RefreshCw,
  PackageCheck,
  Ban,
  FileCheck,
  Pencil,
  Lock,
  PackagePlus,
  RotateCcw,
  History,
  Sparkles,
  FileText,
} from 'lucide-react';
import {
  collection,
  doc,
  onSnapshot,
  query,
  orderBy,
  limit,
} from 'firebase/firestore';
import { db, uploadInvoiceImage } from '../firebase/config';
import { useAuth } from '../context/AuthContext';
import {
  PurchaseOrder,
  Vendor,
  Item,
  PurchaseOrderItem,
  PurchaseOrderStatus,
  BillVerificationAuditEntry,
  RemovedVerificationItemSnapshot,
  Purchase,
} from '../types';
import {
  createPurchaseOrder,
  updateDraftPurchaseOrder,
  updatePurchaseOrderStatus,
  updateVendorContact,
  receivePurchaseOrderTransaction,
  ReceiveOrderLineItem,
} from '../services/restaurantService';
import { exportPurchaseOrderPdf } from '../services/exportService';
import { sendPoViaWhatsAppApi, fetchWhatsAppStatus } from '../services/whatsappClient';
import { WhatsAppPoHistory } from '../components/whatsapp/WhatsAppPoHistory';
import {
  SmartSupplierPoWorkspace,
  type CreatedPurchaseOrderSummary,
} from '../components/purchaseOrders/SmartSupplierPoWorkspace';
import { AddMorePoItemsModal } from '../components/purchaseOrders/AddMorePoItemsModal';
import { ReceiveBillAddItemModal } from '../components/purchaseOrders/ReceiveBillAddItemModal';
import { ReceiveBillRemoveConfirmModal } from '../components/purchaseOrders/ReceiveBillRemoveConfirmModal';
import {
  buildUpdatedPoWhatsAppMessage,
  validatePurchaseCalculationsApi,
} from '../services/procurementService';
import { Modal } from '../components/common/Modal';
import { Badge } from '../components/common/Badge';
import { getLocalDateKey } from '../utils/issueManagement';
import {
  computePoVsInvoiceReconciliation,
  computePurchaseDocumentTotals,
  computePurchaseLineTaxDiscount,
  resolveLegacySafeLineTaxDiscount,
  type DiscountType,
  type GstSupplyType,
  type RoundOffMode,
} from '../utils/purchaseTaxDiscount';
import {
  computeVerificationBreakdown,
  createBillVerificationAuditEntry,
  type VerificationLineRow,
} from '../utils/billVerification';
import {
  ItemTaxDiscountControls,
  PurchaseTotalsSummaryCard,
  SupplyTypeSelector,
  type ItemTaxDiscountControlValues,
} from '../components/purchaseOrders/ItemTaxDiscountEditor';
import type { ReceiveInvoicePricingMode } from '../types';
import {
  AiInvoiceApplyPayload,
  AiInvoiceScannerModal,
} from '../components/purchases/AiInvoiceScannerModal';
import { findDuplicatePurchaseBill } from '../utils/invoiceScannerUtils';

export function normalizePurchaseOrderStatus(rawStatus: any): PurchaseOrderStatus {
  if (!rawStatus) return 'DRAFT';
  const s = String(rawStatus).trim().toUpperCase();
  if (s === 'SENT' || s === 'WHATSAPP_SENT' || s === 'ORDER_SENT' || s === 'DISPATCHED') {
    return 'SENT';
  }
  if (s === 'PARTIALLY_RECEIVED' || s === 'PARTIAL' || s === 'PARTIALLY RECEIVED') {
    return 'PARTIALLY_RECEIVED';
  }
  if (s === 'RECEIVED' || s === 'FULFILLED' || s === 'COMPLETED') {
    return 'RECEIVED';
  }
  if (s === 'CANCELLED' || s === 'CANCELED') {
    return 'CANCELLED';
  }
  if (s === 'PENDING_SEND' || s === 'SENDING' || s === 'PENDING') {
    return 'PENDING_SEND';
  }
  return 'DRAFT';
}

interface WhatsAppModalState {
  isOpen: boolean;
  po: PurchaseOrder | null;
  vendorPhone: string;
  messageText: string;
  messageKind: 'INITIAL_PO' | 'UPDATED_PO' | 'RESEND_PO';
  poRevisionTag?: string;
  updatedMode: 'FULL_UPDATED' | 'ADDED_ONLY';
  confirmedSend: boolean;
  isSending: boolean;
  isNotConnected?: boolean;
  errorMessage?: string;
  successMessage?: string;
}

interface ReceiveModalState {
  isOpen: boolean;
  po: PurchaseOrder | null;
  billNumber: string;
  billDate: string;
  vendorInvoiceTotal: number;
  vendorTotalManuallyEdited: boolean;
  pricingMode: ReceiveInvoicePricingMode;
  supplyType: GstSupplyType;
  roundOffMode: RoundOffMode;
  manualRoundOff: number;
  items: VerificationLineRow[];
  removedAddedItems: RemovedVerificationItemSnapshot[];
  auditHistory: BillVerificationAuditEntry[];
  isAddItemModalOpen: boolean;
  removeConfirmRowKey: string | null;
  isAiScannerOpen: boolean;
  overallDiscountAmount: number;
  aiScanUsed: boolean;
  aiScanConfidence?: 'HIGH' | 'MEDIUM' | 'LOW';
  aiMatchSummary?: {
    matchedCount: number;
    mismatchedCount: number;
    additionalCount: number;
    unbilledCount: number;
  } | null;
  invoiceImageFile: File | null;
  invoiceImagePreview: string | null;
  isOverride: boolean;
  overrideReason: string;
  confirmDifference: boolean;
  confirmPoDifference: boolean;
  validationError: string | null;
  isSubmitting: boolean;
}

export const PurchaseOrdersView: React.FC = () => {
  const { activeRestaurant, activeRestaurantId, user, userProfile, activeRole, hasPermission } = useAuth();

  const canManagePo = hasPermission('manage_po');
  const canReceivePo = hasPermission('receive_po');
  const canAddPoItems = activeRole === 'OWNER' || activeRole === 'MANAGER';
  const [addMoreItemsPo, setAddMoreItemsPo] = useState<PurchaseOrder | null>(null);

  const [orders, setOrders] = useState<PurchaseOrder[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [loading, setLoading] = useState(true);

  // Filter state
  const [statusFilter, setStatusFilter] = useState<string>('ALL');

  // Official WhatsApp Business Platform connection state
  const [whatsAppConnected, setWhatsAppConnected] = useState<boolean>(false);
  const [whatsAppNumber, setWhatsAppNumber] = useState<string>('');

  // Full-Screen Smart Supplier-Wise PO Workspace state
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [poSuccessNotice, setPoSuccessNotice] = useState<{
    title: string;
    detail: string;
  } | null>(null);

  // Edit Draft Purchase Order Modal state (with unified item-wise GST & Discount)
  const [editPoModal, setEditPoModal] = useState<{
    isOpen: boolean;
    po: PurchaseOrder | null;
    supplyType: GstSupplyType;
    roundOffMode: RoundOffMode;
    manualRoundOff: number;
    items: {
      itemId: string;
      itemName: string;
      unit: string;
      orderedQty: number;
      estimatedRate: number;
      reason?: string;
      discountEnabled: boolean;
      discountType: DiscountType;
      discountValue: number;
      gstEnabled: boolean;
      gstPercent: number;
      hsnSac: string;
    }[];
    isSaving: boolean;
    error: string | null;
  }>({
    isOpen: false,
    po: null,
    supplyType: 'INTRA_STATE',
    roundOffMode: 'AUTO',
    manualRoundOff: 0,
    items: [],
    isSaving: false,
    error: null,
  });

  // Vendor Phone Quick Update Modal
  const [phoneModal, setPhoneModal] = useState<{
    isOpen: boolean;
    vendorId: string;
    vendorName: string;
    phone: string;
    poIdPending?: string;
  }>({
    isOpen: false,
    vendorId: '',
    vendorName: '',
    phone: '',
  });

  // WhatsApp Send & Confirmation Modal
  const [whatsappModal, setWhatsappModal] = useState<WhatsAppModalState>({
    isOpen: false,
    po: null,
    vendorPhone: '',
    messageText: '',
    messageKind: 'INITIAL_PO',
    poRevisionTag: undefined,
    updatedMode: 'FULL_UPDATED',
    confirmedSend: false,
    isSending: false,
    errorMessage: '',
    successMessage: '',
  });

  // Receive Order Modal
  const [receiveModal, setReceiveModal] = useState<ReceiveModalState>({
    isOpen: false,
    po: null,
    billNumber: '',
    billDate: new Date().toISOString().slice(0, 10),
    vendorInvoiceTotal: 0,
    vendorTotalManuallyEdited: false,
    pricingMode: 'USE_PO_VALUES',
    supplyType: 'INTRA_STATE',
    roundOffMode: 'AUTO',
    manualRoundOff: 0,
    items: [],
    removedAddedItems: [],
    auditHistory: [],
    isAddItemModalOpen: false,
    removeConfirmRowKey: null,
    isAiScannerOpen: false,
    overallDiscountAmount: 0,
    aiScanUsed: false,
    aiScanConfidence: undefined,
    aiMatchSummary: null,
    invoiceImageFile: null,
    invoiceImagePreview: null,
    isOverride: false,
    overrideReason: '',
    confirmDifference: false,
    confirmPoDifference: false,
    validationError: null,
    isSubmitting: false,
  });

  const fileInputRef = useRef<HTMLInputElement>(null);
  const receiveSubmitLockRef = useRef(false);
  const receiveSubmissionIdRef = useRef<string>('');

  const currencySymbol = activeRestaurant?.currencySymbol || '₹';
  const priceHikeThreshold = activeRestaurant?.priceHikeThresholdPercent ?? 2.0;

  useEffect(() => {
    setOrders([]);
    setVendors([]);
    setItems([]);

    if (!activeRestaurantId) {
      setLoading(false);
      return;
    }

    setLoading(true);

    const unsubOrders = onSnapshot(
      query(
        collection(db, 'restaurants', activeRestaurantId, 'purchaseOrders'),
        orderBy('createdAt', 'desc'),
        limit(100)
      ),
      (snap) => {
        const loadedOrders = snap.docs.map((d) => {
          const data = d.data();
          const rawStatus = data?.status ?? (data as any)?.poStatus ?? (data as any)?.orderStatus;
          return {
            ...data,
            id: d.id,
            status: normalizePurchaseOrderStatus(rawStatus),
          } as PurchaseOrder;
        });
        setOrders(loadedOrders);
        setLoading(false);
      },
      (err) => {
        console.error('Failed to load purchase orders:', err);
        setLoading(false);
      }
    );

    const unsubVendors = onSnapshot(
      collection(db, 'restaurants', activeRestaurantId, 'vendors'),
      (snap) => {
        setVendors(snap.docs.map((d) => ({ ...d.data(), id: d.id }) as Vendor));
      },
      (err) => console.error('Failed to load vendors for PO:', err)
    );

    const unsubItems = onSnapshot(
      collection(db, 'restaurants', activeRestaurantId, 'items'),
      (snap) => {
        setItems(snap.docs.map((d) => ({ ...d.data(), id: d.id }) as Item));
      },
      (err) => console.error('Failed to load items for PO:', err)
    );

    const unsubPurchases = onSnapshot(
      query(
        collection(db, 'restaurants', activeRestaurantId, 'purchases'),
        orderBy('createdAt', 'desc'),
        limit(150)
      ),
      (snap) => {
        setPurchases(snap.docs.map((d) => ({ ...(d.data() as Purchase), id: d.id })));
      },
      (err) => console.warn('Could not listen to purchases for duplicate check:', err)
    );

    return () => {
      unsubOrders();
      unsubVendors();
      unsubItems();
      unsubPurchases();
    };
  }, [activeRestaurantId]);

  // Listen to official WhatsApp Business settings
  useEffect(() => {
    if (!activeRestaurantId) return;
    const unsub = onSnapshot(
      doc(db, 'restaurants', activeRestaurantId, 'settings', 'whatsapp'),
      (snap) => {
        if (snap.exists()) {
          const d = snap.data();
          setWhatsAppConnected(d.connected === true);
          setWhatsAppNumber(d.businessPhoneNumber || '');
        } else {
          setWhatsAppConnected(false);
          setWhatsAppNumber('');
        }
      },
      (err) => {
        console.warn('WhatsApp settings listener notice:', err);
      }
    );
    return () => unsub();
  }, [activeRestaurantId]);

  // -------------------------------------------------------------------------
  // CREATE PO WORKFLOW (FULL-SCREEN SMART SUPPLIER-WISE WORKSPACE)
  // -------------------------------------------------------------------------
  const openCreateModal = () => {
    setPoSuccessNotice(null);
    setIsCreateOpen(true);
  };

  // -------------------------------------------------------------------------
  // EDIT DRAFT PO WORKFLOW (WITH UNIFIED ITEM-WISE GST & DISCOUNT)
  // -------------------------------------------------------------------------
  const openEditPoModal = (po: PurchaseOrder) => {
    const supplyType: GstSupplyType =
      po.supplyType === 'INTER_STATE' ? 'INTER_STATE' : 'INTRA_STATE';
    setEditPoModal({
      isOpen: true,
      po,
      supplyType,
      roundOffMode: po.roundOffMode || 'AUTO',
      manualRoundOff: Number(po.roundOff || 0),
      items: (po.items || []).map((item) => {
        const resolved = resolveLegacySafeLineTaxDiscount({
          quantity: Number(item.orderedQty ?? item.recommendedQuantity ?? 0) || 0,
          rate: Number(item.estimatedRate ?? 0) || 0,
          supplyType,
          discountEnabled: item.discountEnabled,
          discountType: item.discountType,
          discountValue: item.discountValue,
          discountAmount: item.discountAmount,
          gstEnabled: item.gstEnabled,
          gstPercent: item.gstPercent,
          gstAmount: item.gstAmount,
          hsnSac: item.hsnSac,
          finalAmount: item.finalAmount ?? item.estimatedAmount,
        });
        return {
          itemId: item.itemId,
          itemName: item.itemName,
          unit: item.unit,
          orderedQty: Number(item.orderedQty ?? item.recommendedQuantity ?? 0) || 0,
          estimatedRate: Number(item.estimatedRate ?? 0) || 0,
          reason: item.reason,
          discountEnabled: resolved.discountEnabled,
          discountType: resolved.discountType,
          discountValue: resolved.discountValue,
          gstEnabled: resolved.gstEnabled,
          gstPercent: resolved.gstPercent,
          hsnSac: resolved.hsnSac,
        };
      }),
      isSaving: false,
      error: null,
    });
  };

  const handleSaveEditPo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRestaurantId || !editPoModal.po) return;

    const validItems = editPoModal.items.filter((i) => (Number(i.orderedQty) || 0) > 0);
    if (validItems.length === 0) {
      setEditPoModal((prev) => ({
        ...prev,
        error: 'Please keep at least one item with a quantity greater than 0.',
      }));
      return;
    }

    try {
      setEditPoModal((prev) => ({ ...prev, isSaving: true, error: null }));
      await updateDraftPurchaseOrder(
        activeRestaurantId,
        editPoModal.po.id,
        editPoModal.po.poNumber,
        validItems,
        user?.uid || 'system',
        userProfile?.name || user?.displayName || 'Authorized User',
        {
          supplyType: editPoModal.supplyType,
          roundOffMode: editPoModal.roundOffMode,
          manualRoundOff: editPoModal.manualRoundOff,
        }
      );
      setEditPoModal({
        isOpen: false,
        po: null,
        supplyType: 'INTRA_STATE',
        roundOffMode: 'AUTO',
        manualRoundOff: 0,
        items: [],
        isSaving: false,
        error: null,
      });
    } catch (err: any) {
      console.error('Failed to update draft PO:', err);
      setEditPoModal((prev) => ({
        ...prev,
        isSaving: false,
        error: err?.message || 'Failed to update Purchase Order.',
      }));
    }
  };

  // -------------------------------------------------------------------------
  // WHATSAPP WORKFLOW (STRICTLY ONLY ITEM + QUANTITY + UNIT • NO PRICES/RATES/AMOUNTS)
  // -------------------------------------------------------------------------
  const generateWhatsAppMessage = (po: PurchaseOrder, vendorName: string) => {
    const storeName = activeRestaurant?.name || 'STOQO';
    const poDate = po.createdAt
      ? new Date(po.createdAt).toLocaleDateString('en-IN')
      : new Date().toLocaleDateString('en-IN');

    const items = po.items || [];
    const itemsTable = items
      .map((item) => {
        const name = (item.itemName || 'ITEM').toUpperCase().trim();
        const qty = item.orderedQty ?? item.recommendedQuantity ?? 0;
        const unit = (item.unit || 'UNIT').toUpperCase().trim();

        const paddedName = name.padEnd(28, ' ');
        const paddedQty = String(qty).padEnd(10, ' ');
        return `${paddedName} ${paddedQty} ${unit}`;
      })
      .join('\n');

    return `🛒 PURCHASE ORDER

${storeName.toUpperCase()}
Vendor: ${vendorName.toUpperCase()}
PO Number: ${po.poNumber}
Date: ${poDate}

ITEM                         QTY        UNIT
------------------------------------------------
${itemsTable}
------------------------------------------------

Please confirm receipt and delivery schedule.`;
  };

  const handleInitiateWhatsAppSend = async (
    po: PurchaseOrder,
    options?: { messageKind?: 'INITIAL_PO' | 'UPDATED_PO' | 'RESEND_PO'; updatedMode?: 'FULL_UPDATED' | 'ADDED_ONLY' }
  ) => {
    if (!activeRestaurantId) return;

    // Check if vendor has phone number
    const vendor = vendors.find((v) => v.id === po.vendorId);
    const phone = po.vendorPhone || vendor?.phone || vendor?.mobile || '';
    const cleanDigits = phone.replace(/[^0-9]/g, '');

    if (!phone.trim() || cleanDigits.length < 10) {
      // Prompt user to update phone number
      setPhoneModal({
        isOpen: true,
        vendorId: po.vendorId,
        vendorName: po.vendorName,
        phone: phone || '',
        poIdPending: po.id,
      });
      return;
    }

    const messageKind = options?.messageKind || 'INITIAL_PO';
    const updatedMode = options?.updatedMode || 'FULL_UPDATED';
    const revCount = Array.isArray(po.revisionHistory) ? po.revisionHistory.length : 1;
    const poRevisionTag = messageKind === 'UPDATED_PO' ? `Rev ${revCount}` : undefined;

    const messageText =
      messageKind === 'UPDATED_PO'
        ? buildUpdatedPoWhatsAppMessage(po, activeRestaurant?.name || 'STOQO', updatedMode)
        : generateWhatsAppMessage(po, po.vendorName);

    // Check official WhatsApp Cloud API connection status in background
    let isConnected = false;
    try {
      const statusRes = await fetchWhatsAppStatus(activeRestaurantId);
      isConnected = !!statusRes.connected;
    } catch (e: any) {
      console.warn('Failed to verify WhatsApp connection status:', e);
    }

    setWhatsappModal({
      isOpen: true,
      po,
      vendorPhone: phone,
      messageText,
      messageKind,
      poRevisionTag,
      updatedMode,
      confirmedSend: messageKind !== 'UPDATED_PO',
      isSending: false,
      isNotConnected: !isConnected,
      errorMessage: '',
      successMessage: '',
    });
  };

  const handleOpenInWhatsAppManual = async () => {
    if (!whatsappModal.po) return;
    if (whatsappModal.messageKind === 'UPDATED_PO' && !whatsappModal.confirmedSend) {
      setWhatsappModal((prev) => ({
        ...prev,
        errorMessage: 'Please confirm sending the updated Purchase Order before proceeding.',
      }));
      return;
    }

    const targetPo = whatsappModal.po;
    const currentStatus = normalizePurchaseOrderStatus(targetPo.status);
    const nextStatus: PurchaseOrderStatus =
      currentStatus === 'PARTIALLY_RECEIVED' ? 'PARTIALLY_RECEIVED' : 'SENT';

    const phone = whatsappModal.vendorPhone;
    const cleanDigits = phone.replace(/[^0-9]/g, '');
    const encodedText = encodeURIComponent(whatsappModal.messageText);
    const waUrl = cleanDigits
      ? `https://wa.me/${cleanDigits}?text=${encodedText}`
      : `https://wa.me/?text=${encodedText}`;
    window.open(waUrl, '_blank', 'noopener,noreferrer');

    if (activeRestaurantId && targetPo.id) {
      try {
        await updatePurchaseOrderStatus(
          activeRestaurantId,
          targetPo.id,
          nextStatus,
          user?.uid || 'system',
          userProfile?.name || 'Staff User',
          {
            vendorPhone: whatsappModal.vendorPhone,
            whatsappSessionInfo:
              whatsappModal.messageKind === 'UPDATED_PO'
                ? 'Updated PO opened via WhatsApp Web / App'
                : 'Order opened via WhatsApp Web / App',
          }
        );

        setOrders((prev) =>
          prev.map((o) =>
            o.id === targetPo.id
              ? {
                  ...o,
                  status: nextStatus,
                  vendorPhone: whatsappModal.vendorPhone,
                  hasPendingWhatsAppUpdate: false,
                  sentAt: o.sentAt || new Date().toISOString(),
                }
              : o
          )
        );

        if (statusFilter === 'DRAFT') {
          setStatusFilter('ALL');
        }

        setWhatsappModal((prev) => ({ ...prev, isOpen: false }));
      } catch (manualErr) {
        console.warn('Manual WhatsApp PO status update note:', manualErr);
      }
    }
  };

  const handleExecuteWhatsAppSend = async () => {
    if (!activeRestaurantId || !whatsappModal.po) return;
    if (whatsappModal.messageKind === 'UPDATED_PO' && !whatsappModal.confirmedSend) {
      setWhatsappModal((prev) => ({
        ...prev,
        errorMessage: 'Please check the confirmation box before sending the updated Purchase Order.',
      }));
      return;
    }

    const targetPo = whatsappModal.po;
    const currentStatus = normalizePurchaseOrderStatus(targetPo.status);
    const nextStatus: PurchaseOrderStatus =
      currentStatus === 'PARTIALLY_RECEIVED' ? 'PARTIALLY_RECEIVED' : 'SENT';

    try {
      setWhatsappModal((prev) => ({ ...prev, isSending: true, errorMessage: '' }));

      // Call dedicated WhatsApp backend server (preserves original message history and records UPDATED_PO separately)
      const res = await sendPoViaWhatsAppApi({
        restaurantId: activeRestaurantId,
        purchaseOrderId: targetPo.id,
        vendorId: targetPo.vendorId,
        vendorPhone: whatsappModal.vendorPhone,
        messageBody: whatsappModal.messageText,
        messageKind: whatsappModal.messageKind,
        poRevisionTag: whatsappModal.poRevisionTag,
        po: targetPo,
        userUid: user?.uid || 'staff',
        userName: userProfile?.name || 'Staff User',
        userRole: activeRole || 'DEPARTMENT_STAFF',
      });

      // Keep Firestore PO status synced without downgrading PARTIALLY_RECEIVED
      try {
        await updatePurchaseOrderStatus(
          activeRestaurantId,
          targetPo.id,
          nextStatus,
          user?.uid || 'system',
          userProfile?.name || 'Authorized User',
          {
            whatsappMessageId: res.messageId,
            vendorPhone: whatsappModal.vendorPhone,
            whatsappSessionInfo:
              whatsappModal.messageKind === 'UPDATED_PO'
                ? 'Updated PO sent via official WhatsApp Business Cloud API'
                : 'Order sent via official WhatsApp Business Cloud API',
          }
        );
      } catch (statusErr) {
        console.warn('Status update warning:', statusErr);
      }

      const nowIso = new Date().toISOString();
      setOrders((prev) =>
        prev.map((o) =>
          o.id === targetPo.id
            ? {
                ...o,
                status: nextStatus,
                whatsappMessageId: res.messageId,
                vendorPhone: whatsappModal.vendorPhone,
                hasPendingWhatsAppUpdate: false,
                sentAt: o.sentAt || nowIso,
                ...(whatsappModal.messageKind === 'UPDATED_PO'
                  ? { lastUpdatedWhatsAppSentAt: nowIso }
                  : {}),
              }
            : o
        )
      );

      if (statusFilter === 'DRAFT') {
        setStatusFilter('ALL');
      }

      setWhatsappModal((prev) => ({ ...prev, isOpen: false, isSending: false, errorMessage: '' }));
      setPoSuccessNotice({
        title:
          whatsappModal.messageKind === 'UPDATED_PO'
            ? `Updated PO ${targetPo.poNumber} sent on WhatsApp`
            : `PO ${targetPo.poNumber} sent to ${targetPo.vendorName} via WhatsApp`,
        detail:
          whatsappModal.messageKind === 'UPDATED_PO'
            ? `Sent text-only updated item list (no prices or rates) to ${whatsappModal.vendorPhone}. Original and updated dispatch statuses are preserved separately in the WhatsApp log.`
            : `Order dispatched to ${whatsappModal.vendorPhone}. Status is now ${nextStatus.replace(/_/g, ' ')}.`,
      });
    } catch (err: any) {
      console.error('Failed to dispatch PO via WhatsApp Cloud API:', err);
      const errMsg = err.message || 'WhatsApp Cloud API dispatch failed. Please retry.';
      setWhatsappModal((prev) => ({
        ...prev,
        isSending: false,
        errorMessage: errMsg,
      }));
    }
  };

  const handleSaveVendorPhone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRestaurantId || !phoneModal.vendorId || !phoneModal.phone.trim()) return;

    const cleanDigits = phoneModal.phone.replace(/[^0-9]/g, '');
    if (cleanDigits.length < 10) {
      alert('Invalid WhatsApp number. Mobile number must contain at least 10 digits.');
      return;
    }

    try {
      await updateVendorContact(
        activeRestaurantId,
        phoneModal.vendorId,
        phoneModal.phone.trim(),
        user?.uid,
        userProfile?.name
      );

      const pendingPoId = phoneModal.poIdPending;
      setPhoneModal({ isOpen: false, vendorId: '', vendorName: '', phone: '' });

      // If there was a pending PO send, trigger it now
      if (pendingPoId) {
        const targetPo = orders.find((o) => o.id === pendingPoId);
        if (targetPo) {
          targetPo.vendorPhone = phoneModal.phone.trim();
          handleInitiateWhatsAppSend(targetPo);
        }
      }
    } catch (e) {
      console.error('Failed to update vendor phone:', e);
    }
  };

  const handleCancelPo = async (po: PurchaseOrder) => {
    if (!activeRestaurantId) return;
    const confirmed = window.confirm(`Are you sure you want to cancel Purchase Order ${po.poNumber}?`);
    if (!confirmed) return;

    try {
      await updatePurchaseOrderStatus(
        activeRestaurantId,
        po.id,
        'CANCELLED',
        user?.uid || 'system',
        userProfile?.name || 'Authorized User',
        { cancelReason: 'Cancelled by user request' }
      );
    } catch (err) {
      console.error('Failed to cancel PO:', err);
    }
  };

  // -------------------------------------------------------------------------
  // RECEIVE ORDER WORKFLOW (OPTION A: USE PO VALUES / OPTION B: ACTUAL INVOICE)
  // -------------------------------------------------------------------------
  const openReceiveModal = (po: PurchaseOrder) => {
    const normalizedStatus = normalizePurchaseOrderStatus(
      po.status ?? (po as any).poStatus ?? (po as any).orderStatus
    );
    const isReadOnlyReceived = normalizedStatus === 'RECEIVED';

    receiveSubmitLockRef.current = false;
    receiveSubmissionIdRef.current = isReadOnlyReceived
      ? ''
      : `rec_${po.id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    const poSupplyType: GstSupplyType =
      po.supplyType === 'INTER_STATE' ? 'INTER_STATE' : 'INTRA_STATE';
    const poRoundOffMode: RoundOffMode = po.roundOffMode || 'AUTO';
    const poManualRoundOff = Number(po.roundOff || 0);

    const modalItems: VerificationLineRow[] = po.items.map((item, idx) => {
      const ordered = item.orderedQty || item.recommendedQuantity || 0;
      const prevRecv = item.previouslyReceivedQty || item.receivedQty || 0;
      const wasRemovedInLockedPo = Boolean(isReadOnlyReceived && item.removedFromBillVerification);
      const remainingNeeded = wasRemovedInLockedPo
        ? 0
        : isReadOnlyReceived
        ? Number(item.receivedQty || prevRecv || 0)
        : Math.max(0, ordered - prevRecv);
      const estRate = Number(item.estimatedRate || 0);

      const poResolved = resolveLegacySafeLineTaxDiscount({
        quantity: ordered,
        rate: estRate,
        supplyType: poSupplyType,
        discountEnabled: item.discountEnabled,
        discountType: item.discountType,
        discountValue: item.discountValue,
        discountAmount: item.discountAmount,
        gstEnabled: item.gstEnabled,
        gstPercent: item.gstPercent,
        gstAmount: item.gstAmount,
        hsnSac: item.hsnSac,
        finalAmount: item.finalAmount ?? item.estimatedAmount,
      });

      const actualRate = Number(item.actualRate ?? estRate);

      const actualDiscountEnabled = isReadOnlyReceived
        ? Boolean(item.actualDiscountEnabled ?? poResolved.discountEnabled)
        : poResolved.discountEnabled;
      const actualDiscountType: DiscountType = isReadOnlyReceived
        ? (item.actualDiscountType ?? poResolved.discountType)
        : poResolved.discountType;
      const actualDiscountValue = isReadOnlyReceived
        ? Number(item.actualDiscountValue ?? poResolved.discountValue)
        : poResolved.discountValue;
      const actualGstEnabled = isReadOnlyReceived
        ? Boolean(item.actualGstEnabled ?? poResolved.gstEnabled)
        : poResolved.gstEnabled;
      const actualGstPercent = isReadOnlyReceived
        ? Number(item.actualGstPercent ?? poResolved.gstPercent)
        : poResolved.gstPercent;
      const actualHsnSac = isReadOnlyReceived
        ? String(item.actualHsnSac ?? poResolved.hsnSac ?? '')
        : poResolved.hsnSac;

      return {
        rowKey: `po_${item.itemId}_${idx}`,
        itemId: item.itemId,
        itemName: item.itemName,
        unit: item.unit,
        category: item.category,
        orderedQty: ordered,
        previouslyReceivedQty: prevRecv,
        newlyReceivedQty: remainingNeeded,
        estimatedRate: estRate,
        actualRate,
        poDiscountEnabled: poResolved.discountEnabled,
        poDiscountType: poResolved.discountType,
        poDiscountValue: poResolved.discountValue,
        poGstEnabled: poResolved.gstEnabled,
        poGstPercent: poResolved.gstPercent,
        poHsnSac: poResolved.hsnSac,
        discountEnabled: actualDiscountEnabled,
        discountType: actualDiscountType,
        discountValue: actualDiscountValue,
        gstEnabled: actualGstEnabled,
        gstPercent: actualGstPercent,
        hsnSac: actualHsnSac,
        isCustomItem: Boolean(item.isCustomItem),
        removedFromBillVerification: wasRemovedInLockedPo,
        removalReason: wasRemovedInLockedPo ? item.removalReason : undefined,
        removedByUid: wasRemovedInLockedPo ? item.removedByUid : undefined,
        removedByName: wasRemovedInLockedPo ? item.removedByName : undefined,
        removedAt: wasRemovedInLockedPo ? item.removedAt : undefined,
      };
    });

    // When inspecting a locked RECEIVED PO, also append extra items added during verification
    if (isReadOnlyReceived && Array.isArray(po.extraBilledItems) && po.extraBilledItems.length > 0) {
      po.extraBilledItems.forEach((ex, exIdx) => {
        modalItems.push({
          rowKey: `extra_${ex.itemId}_${exIdx}`,
          itemId: ex.itemId,
          itemName: ex.itemName,
          unit: ex.unit,
          orderedQty: 0,
          previouslyReceivedQty: 0,
          newlyReceivedQty: Number(ex.quantity || 0),
          estimatedRate: 0,
          actualRate: Number(ex.actualRate || 0),
          poDiscountEnabled: false,
          poDiscountType: 'PERCENT',
          poDiscountValue: 0,
          poGstEnabled: false,
          poGstPercent: 0,
          poHsnSac: '',
          discountEnabled: Boolean(ex.discountEnabled),
          discountType: ex.discountType === 'FIXED' ? 'FIXED' : 'PERCENT',
          discountValue: Number(ex.discountValue || 0),
          gstEnabled: Boolean(ex.gstEnabled),
          gstPercent: Number(ex.gstPercent || 0),
          hsnSac: String(ex.hsnSac || ''),
          addedDuringBillVerification: true,
          isCustomItem: Boolean(ex.isCustomItem),
          createInventoryMaster: ex.stockTreatment === 'ADD_TO_INVENTORY',
          addedReason: ex.addedReason,
          addedByUid: ex.addedByUid,
          addedByName: ex.addedByName,
          addedAt: ex.addedAt,
        });
      });
    }

    const initialBreakdown = computeVerificationBreakdown(modalItems, {
      actualSupplyType: poSupplyType,
      roundOffMode: poRoundOffMode,
      manualRoundOff: poManualRoundOff,
      poSupplyType,
      poRoundOffMode,
      poManualRoundOff,
    });

    const todayLocal = getLocalDateKey(new Date(), activeRestaurant?.timezone);

    setReceiveModal({
      isOpen: true,
      po,
      billNumber: isReadOnlyReceived ? po.billNumber || '' : '',
      billDate:
        isReadOnlyReceived && po.receivedAt
          ? getLocalDateKey(po.receivedAt, activeRestaurant?.timezone)
          : todayLocal,
      vendorInvoiceTotal: isReadOnlyReceived
        ? Number(po.invoiceTotal ?? po.calculatedInvoiceTotal ?? initialBreakdown.actualTotals.finalTotal)
        : initialBreakdown.actualTotals.finalTotal,
      vendorTotalManuallyEdited: isReadOnlyReceived,
      pricingMode: 'USE_PO_VALUES',
      supplyType: poSupplyType,
      roundOffMode: poRoundOffMode,
      manualRoundOff: poManualRoundOff,
      items: modalItems,
      removedAddedItems: [],
      auditHistory: isReadOnlyReceived && Array.isArray(po.billVerificationAuditHistory)
        ? po.billVerificationAuditHistory
        : [],
      isAddItemModalOpen: false,
      removeConfirmRowKey: null,
      isAiScannerOpen: false,
      overallDiscountAmount: 0,
      aiScanUsed: false,
      aiScanConfidence: undefined,
      aiMatchSummary: null,
      invoiceImageFile: null,
      invoiceImagePreview: isReadOnlyReceived && po.invoiceImageUrl ? po.invoiceImageUrl : null,
      isOverride: false,
      overrideReason: '',
      confirmDifference: false,
      confirmPoDifference: false,
      validationError: null,
      isSubmitting: false,
    });
  };

  const handleApplyAiScanToReceiveModal = (payload: AiInvoiceApplyPayload) => {
    const actorUid = user?.uid || 'system';
    const actorName = userProfile?.name || user?.displayName || 'Authorized User';
    const nowIso = new Date().toISOString();

    setReceiveModal((prev) => {
      const poBaseRows = prev.items.filter((row) => !row.addedDuringBillVerification);
      const matchedByPoIdx = new Map<number, (typeof payload.items)[number]>();
      const extraScannedRows: (typeof payload.items) = [];

      let matchedCount = 0;
      let mismatchedCount = 0;

      payload.items.forEach((scannedRow) => {
        if (
          typeof scannedRow.matchedPoItemIndex === 'number' &&
          scannedRow.matchedPoItemIndex >= 0 &&
          !matchedByPoIdx.has(scannedRow.matchedPoItemIndex)
        ) {
          matchedByPoIdx.set(scannedRow.matchedPoItemIndex, scannedRow);
          if (scannedRow.poMatchCategory === 'MATCHED') matchedCount += 1;
          else mismatchedCount += 1;
        } else {
          extraScannedRows.push(scannedRow);
        }
      });

      const updatedPoRows: VerificationLineRow[] = poBaseRows.map((row, idx) => {
        const matched = matchedByPoIdx.get(idx);
        if (!matched) {
          return {
            ...row,
            newlyReceivedQty: 0,
          };
        }
        return {
          ...row,
          newlyReceivedQty: matched.quantity,
          actualRate: matched.rate,
          discountEnabled: matched.discountEnabled,
          discountType: matched.discountType,
          discountValue: matched.discountValue,
          gstEnabled: matched.gstEnabled,
          gstPercent: matched.gstPercent,
          hsnSac: matched.hsnSac || row.hsnSac,
          removedFromBillVerification: false,
          removalReason: undefined,
          removedByUid: undefined,
          removedByName: undefined,
          removedAt: undefined,
        };
      });

      const newExtraAuditEntries: BillVerificationAuditEntry[] = [];
      const addedVerificationRows: VerificationLineRow[] = extraScannedRows.map((ex, idx) => {
        const resolvedItemId =
          !ex.isCustomItem && ex.inventoryItemId
            ? ex.inventoryItemId
            : `custom_ai_${Date.now()}_${idx}`;
        const createInventoryMaster =
          !ex.isCustomItem || ex.stockTreatment === 'ADD_TO_INVENTORY';
        const addedReason = 'Detected on scanned supplier invoice (missing from PO)';

        newExtraAuditEntries.push(
          createBillVerificationAuditEntry({
            action: 'ITEM_ADDED',
            itemId: resolvedItemId,
            itemName: ex.itemName,
            unit: ex.unit || 'Unit',
            originalQty: 0,
            updatedQty: ex.quantity,
            reason: addedReason,
            isPoItem: false,
            isAddedItem: true,
            isCustomItem: ex.isCustomItem,
            createInventoryMaster,
            actorUid,
            actorName,
            timestamp: nowIso,
          })
        );

        return {
          rowKey: `added_ai_${resolvedItemId}_${idx}`,
          itemId: resolvedItemId,
          itemName: ex.itemName,
          unit: ex.unit || 'Unit',
          orderedQty: 0,
          previouslyReceivedQty: 0,
          newlyReceivedQty: ex.quantity,
          estimatedRate: 0,
          actualRate: ex.rate,
          poDiscountEnabled: false,
          poDiscountType: 'PERCENT',
          poDiscountValue: 0,
          poGstEnabled: false,
          poGstPercent: 0,
          poHsnSac: '',
          discountEnabled: ex.discountEnabled,
          discountType: ex.discountType,
          discountValue: ex.discountValue,
          gstEnabled: ex.gstEnabled,
          gstPercent: ex.gstPercent,
          hsnSac: ex.hsnSac,
          addedDuringBillVerification: true,
          isCustomItem: ex.isCustomItem,
          createInventoryMaster,
          addedReason,
          addedByUid: actorUid,
          addedByName: actorName,
          addedAt: nowIso,
        };
      });

      const mergedItems = [...updatedPoRows, ...addedVerificationRows];
      const nextFinal = recomputeReceiveFinalTotal(
        mergedItems,
        payload.supplyType,
        payload.roundOffMode,
        payload.manualRoundOff
      );
      const unbilledCount = poBaseRows.filter((_, idx) => !matchedByPoIdx.has(idx)).length;

      return {
        ...prev,
        isAiScannerOpen: false,
        billNumber: payload.invoiceNumber || prev.billNumber,
        billDate: payload.invoiceDate || prev.billDate,
        pricingMode: 'ACTUAL_SUPPLIER_INVOICE',
        supplyType: payload.supplyType,
        roundOffMode: payload.roundOffMode,
        manualRoundOff: payload.manualRoundOff,
        overallDiscountAmount: payload.overallDiscountAmount,
        aiScanUsed: true,
        aiScanConfidence: payload.aiConfidence,
        aiMatchSummary: {
          matchedCount,
          mismatchedCount,
          additionalCount: addedVerificationRows.length,
          unbilledCount,
        },
        items: mergedItems,
        auditHistory: [...prev.auditHistory, ...newExtraAuditEntries],
        invoiceImageFile: payload.attachedFile || prev.invoiceImageFile,
        invoiceImagePreview: payload.attachedPreviewUrl || prev.invoiceImagePreview,
        vendorInvoiceTotal: payload.printedGrandTotal || nextFinal,
        vendorTotalManuallyEdited: Boolean(payload.printedGrandTotal),
        validationError: null,
      };
    });
  };

  const recomputeReceiveFinalTotal = (
    itemsList: VerificationLineRow[],
    supplyType: GstSupplyType,
    roundOffMode: RoundOffMode,
    manualRoundOff: number
  ) => {
    return computeVerificationBreakdown(itemsList, {
      actualSupplyType: supplyType,
      roundOffMode,
      manualRoundOff,
      poSupplyType: supplyType,
    }).actualTotals.finalTotal;
  };

  const handleReceivePricingModeChange = (mode: ReceiveInvoicePricingMode) => {
    setReceiveModal((prev) => {
      const nextItems =
        mode === 'USE_PO_VALUES'
          ? prev.items.map((row) =>
              row.addedDuringBillVerification
                ? row
                : {
                    ...row,
                    actualRate: row.estimatedRate,
                    discountEnabled: row.poDiscountEnabled,
                    discountType: row.poDiscountType,
                    discountValue: row.poDiscountValue,
                    gstEnabled: row.poGstEnabled,
                    gstPercent: row.poGstPercent,
                    hsnSac: row.poHsnSac,
                  }
            )
          : prev.items;

      const nextSupplyType: GstSupplyType =
        mode === 'USE_PO_VALUES' && prev.po?.supplyType === 'INTER_STATE'
          ? 'INTER_STATE'
          : mode === 'USE_PO_VALUES'
          ? 'INTRA_STATE'
          : prev.supplyType;

      const nextFinal = recomputeReceiveFinalTotal(
        nextItems,
        nextSupplyType,
        prev.roundOffMode,
        prev.manualRoundOff
      );

      return {
        ...prev,
        pricingMode: mode,
        supplyType: nextSupplyType,
        items: nextItems,
        vendorInvoiceTotal: prev.vendorTotalManuallyEdited ? prev.vendorInvoiceTotal : nextFinal,
        validationError: null,
      };
    });
  };

  const updateReceiveItemField = (
    rowKey: string,
    field: 'newlyReceivedQty' | 'actualRate',
    val: number
  ) => {
    setReceiveModal((prev) => {
      const updated = prev.items.map((row) => {
        if (row.rowKey !== rowKey) return row;
        if (field === 'newlyReceivedQty') {
          return { ...row, newlyReceivedQty: Math.max(0, Number(val) || 0) };
        }
        return { ...row, actualRate: Math.max(0, Number(val) || 0) };
      });
      const nextFinal = recomputeReceiveFinalTotal(
        updated,
        prev.supplyType,
        prev.roundOffMode,
        prev.manualRoundOff
      );
      return {
        ...prev,
        items: updated,
        pricingMode: field === 'actualRate' ? 'ACTUAL_SUPPLIER_INVOICE' : prev.pricingMode,
        vendorInvoiceTotal: prev.vendorTotalManuallyEdited ? prev.vendorInvoiceTotal : nextFinal,
        validationError: null,
      };
    });
  };

  const updateReceiveItemTaxDiscount = (
    rowKey: string,
    patch: Partial<ItemTaxDiscountControlValues>
  ) => {
    setReceiveModal((prev) => {
      const updated = prev.items.map((row) =>
        row.rowKey === rowKey ? { ...row, ...patch } : row
      );
      const nextFinal = recomputeReceiveFinalTotal(
        updated,
        prev.supplyType,
        prev.roundOffMode,
        prev.manualRoundOff
      );
      return {
        ...prev,
        pricingMode: 'ACTUAL_SUPPLIER_INVOICE',
        items: updated,
        vendorInvoiceTotal: prev.vendorTotalManuallyEdited ? prev.vendorInvoiceTotal : nextFinal,
        validationError: null,
      };
    });
  };

  const handleAddVerificationItem = (newRow: VerificationLineRow) => {
    const actorUid = user?.uid || 'system';
    const actorName = userProfile?.name || user?.displayName || 'Authorized User';
    setReceiveModal((prev) => {
      const updatedItems = [...prev.items, newRow];
      const nextFinal = recomputeReceiveFinalTotal(
        updatedItems,
        prev.supplyType,
        prev.roundOffMode,
        prev.manualRoundOff
      );
      const auditEntry = createBillVerificationAuditEntry({
        action: 'ITEM_ADDED',
        itemId: newRow.itemId,
        itemName: newRow.itemName,
        unit: newRow.unit,
        originalQty: 0,
        updatedQty: newRow.newlyReceivedQty,
        reason: newRow.addedReason || 'Added during supplier bill verification',
        isPoItem: false,
        isAddedItem: true,
        isCustomItem: Boolean(newRow.isCustomItem),
        createInventoryMaster: Boolean(newRow.createInventoryMaster),
        actorUid,
        actorName,
        timestamp: newRow.addedAt,
      });
      return {
        ...prev,
        pricingMode: 'ACTUAL_SUPPLIER_INVOICE',
        items: updatedItems,
        auditHistory: [...prev.auditHistory, auditEntry],
        isAddItemModalOpen: false,
        vendorInvoiceTotal: prev.vendorTotalManuallyEdited ? prev.vendorInvoiceTotal : nextFinal,
        validationError: null,
      };
    });
  };

  const handleConfirmRemoveItem = (reason: string) => {
    const actorUid = user?.uid || 'system';
    const actorName = userProfile?.name || user?.displayName || 'Authorized User';
    const now = new Date().toISOString();

    setReceiveModal((prev) => {
      const target = prev.items.find((r) => r.rowKey === prev.removeConfirmRowKey);
      if (!target) {
        return { ...prev, removeConfirmRowKey: null };
      }

      const auditEntry = createBillVerificationAuditEntry({
        action: 'ITEM_REMOVED',
        itemId: target.itemId,
        itemName: target.itemName,
        unit: target.unit,
        originalQty: target.addedDuringBillVerification
          ? target.newlyReceivedQty
          : target.orderedQty,
        updatedQty: 0,
        reason,
        isPoItem: !target.addedDuringBillVerification,
        isAddedItem: Boolean(target.addedDuringBillVerification),
        isCustomItem: Boolean(target.isCustomItem),
        actorUid,
        actorName,
        timestamp: now,
      });

      const snapshot: RemovedVerificationItemSnapshot = {
        itemId: target.itemId,
        itemName: target.itemName,
        unit: target.unit,
        orderedQty: target.orderedQty,
        estimatedRate: target.estimatedRate,
        estimatedAmount: Number((target.orderedQty * target.estimatedRate).toFixed(2)),
        removalReason: reason,
        removedByUid: actorUid,
        removedByName: actorName,
        removedAt: now,
        wasAddedDuringVerification: Boolean(target.addedDuringBillVerification),
      };

      const updatedItems = target.addedDuringBillVerification
        ? prev.items.filter((r) => r.rowKey !== target.rowKey)
        : prev.items.map((r) =>
            r.rowKey === target.rowKey
              ? {
                  ...r,
                  newlyReceivedQty: 0,
                  removedFromBillVerification: true,
                  removalReason: reason,
                  removedByUid: actorUid,
                  removedByName: actorName,
                  removedAt: now,
                }
              : r
          );

      const updatedRemovedAdded = target.addedDuringBillVerification
        ? [...prev.removedAddedItems, snapshot]
        : prev.removedAddedItems;

      const nextFinal = recomputeReceiveFinalTotal(
        updatedItems,
        prev.supplyType,
        prev.roundOffMode,
        prev.manualRoundOff
      );

      return {
        ...prev,
        items: updatedItems,
        removedAddedItems: updatedRemovedAdded,
        auditHistory: [...prev.auditHistory, auditEntry],
        removeConfirmRowKey: null,
        vendorInvoiceTotal: prev.vendorTotalManuallyEdited ? prev.vendorInvoiceTotal : nextFinal,
        validationError: null,
      };
    });
  };

  const handleRestoreRemovedItem = (rowKey: string) => {
    const actorUid = user?.uid || 'system';
    const actorName = userProfile?.name || user?.displayName || 'Authorized User';
    const now = new Date().toISOString();

    setReceiveModal((prev) => {
      const target = prev.items.find((r) => r.rowKey === rowKey);
      if (!target) return prev;
      const restoredQty = Math.max(0, target.orderedQty - target.previouslyReceivedQty);

      const auditEntry = createBillVerificationAuditEntry({
        action: 'ITEM_RESTORED',
        itemId: target.itemId,
        itemName: target.itemName,
        unit: target.unit,
        originalQty: 0,
        updatedQty: restoredQty,
        reason: 'Restored item back into supplier bill verification',
        isPoItem: !target.addedDuringBillVerification,
        actorUid,
        actorName,
        timestamp: now,
      });

      const updatedItems = prev.items.map((r) =>
        r.rowKey === rowKey
          ? {
              ...r,
              newlyReceivedQty: restoredQty,
              removedFromBillVerification: false,
              removalReason: undefined,
              removedByUid: undefined,
              removedByName: undefined,
              removedAt: undefined,
            }
          : r
      );

      const nextFinal = recomputeReceiveFinalTotal(
        updatedItems,
        prev.supplyType,
        prev.roundOffMode,
        prev.manualRoundOff
      );

      return {
        ...prev,
        items: updatedItems,
        auditHistory: [...prev.auditHistory, auditEntry],
        vendorInvoiceTotal: prev.vendorTotalManuallyEdited ? prev.vendorInvoiceTotal : nextFinal,
        validationError: null,
      };
    });
  };

  // Image Upload Handling
  const handleImageSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onloadend = () => {
      setReceiveModal((prev) => ({
        ...prev,
        invoiceImageFile: file,
        invoiceImagePreview: reader.result as string,
      }));
    };
    reader.readAsDataURL(file);
  };

  const handleRemoveImage = () => {
    setReceiveModal((prev) => ({
      ...prev,
      invoiceImageFile: null,
      invoiceImagePreview: null,
    }));
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  // Unified Verification Calculations inside Receive Modal (excludes removed items from live totals)
  const poOriginalSupplyType: GstSupplyType =
    receiveModal.po?.supplyType === 'INTER_STATE' ? 'INTER_STATE' : 'INTRA_STATE';
  const receiveVerificationBreakdown = computeVerificationBreakdown(receiveModal.items, {
    actualSupplyType: receiveModal.supplyType,
    roundOffMode: receiveModal.roundOffMode,
    manualRoundOff: receiveModal.manualRoundOff,
    poSupplyType: poOriginalSupplyType,
    poRoundOffMode: receiveModal.po?.roundOffMode || 'AUTO',
    poManualRoundOff: Number(receiveModal.po?.roundOff || 0),
  });

  const receiveActualTotals = receiveVerificationBreakdown.actualTotals;
  const receivePoEstimatedTotals = receiveVerificationBreakdown.poEstimatedTotals;

  const receivePoEstimateTotalValue =
    receiveModal.po?.estimatedTotal ??
    receiveModal.po?.totalEstimatedAmount ??
    receivePoEstimatedTotals.finalTotal;

  const receiveReconciliation = computePoVsInvoiceReconciliation({
    poEstimatedTotal: receivePoEstimateTotalValue,
    invoiceTotals: receiveActualTotals,
    enteredVendorInvoiceTotal: receiveModal.vendorInvoiceTotal,
  });

  const calculatedInvoiceTotal = receiveActualTotals.finalTotal;
  const invoiceDifference = Number(
    Math.abs(calculatedInvoiceTotal - receiveModal.vendorInvoiceTotal).toFixed(2)
  );
  const hasInvoiceTotalMismatch = invoiceDifference > 0.05;
  const hasPoVsActualDifference = Math.abs(receiveReconciliation.poVsActualDifference) > 0.01;

  // Price hike check (for active non-removed items with PO estimated rate)
  const priceHikedItems = receiveVerificationBreakdown.activeItems.filter((it) => {
    if (it.estimatedRate <= 0 || it.newlyReceivedQty <= 0) return false;
    const pct = ((it.actualRate - it.estimatedRate) / it.estimatedRate) * 100;
    return pct >= priceHikeThreshold;
  });

  const hasPriceHike = priceHikedItems.length > 0;

  const receiveDuplicateCheck = findDuplicatePurchaseBill({
    billNumber: receiveModal.billNumber,
    vendorId: receiveModal.po?.vendorId,
    vendorName: receiveModal.po?.vendorName,
    purchases,
  });

  const handleConfirmReceiveOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRestaurantId || !receiveModal.po) return;
    if (receiveSubmitLockRef.current || receiveModal.isSubmitting) return;

    const currentStatus = normalizePurchaseOrderStatus(
      receiveModal.po.status ??
        (receiveModal.po as any).poStatus ??
        (receiveModal.po as any).orderStatus
    );
    if (currentStatus === 'RECEIVED' || currentStatus === 'CANCELLED') {
      return;
    }

    const setErr = (msg: string) =>
      setReceiveModal((prev) => ({ ...prev, validationError: msg }));

    if (!receiveModal.billNumber.trim()) {
      setErr('Please enter the Vendor Invoice / Bill Number.');
      return;
    }

    if (receiveDuplicateCheck.isDuplicate) {
      setErr(receiveDuplicateCheck.reason);
      return;
    }

    if (receiveModal.vendorInvoiceTotal <= 0) {
      setErr('Please enter the Vendor Invoice Total as stated on the physical bill.');
      return;
    }

    const itemsReceiving = receiveVerificationBreakdown.activeItems.filter(
      (it) => it.newlyReceivedQty > 0
    );
    if (itemsReceiving.length === 0) {
      setErr(
        'Please specify a received quantity greater than 0 for at least one non-removed item, or add the delivered invoice item.'
      );
      return;
    }

    if (hasPriceHike && !receiveModal.overrideReason.trim()) {
      setErr(
        `Price hike detected (+${priceHikeThreshold}%). A manager safeguard override reason is required.`
      );
      return;
    }

    if (hasInvoiceTotalMismatch && !receiveModal.confirmDifference) {
      setErr(
        `Printed bill mismatch of ${currencySymbol}${invoiceDifference.toFixed(
          2
        )}. Please verify line values or check "Confirm Invoice Discrepancy" to proceed.`
      );
      return;
    }

    if (hasPoVsActualDifference && !receiveModal.confirmPoDifference) {
      setErr(
        'Actual Supplier Invoice differs from the PO Estimate. Please review the Bill Received Final Summary and check the confirmation box before receiving.'
      );
      return;
    }

    try {
      receiveSubmitLockRef.current = true;
      setReceiveModal((prev) => ({ ...prev, isSubmitting: true, validationError: null }));

      const actorUid = user?.uid || 'system';
      const actorName = userProfile?.name || user?.displayName || 'Authorized User';
      const nowIso = new Date().toISOString();

      // Build complete removed items snapshot (removed PO items + any added-then-removed items)
      const removedSnapshots: RemovedVerificationItemSnapshot[] = [
        ...receiveVerificationBreakdown.removedItems.map((rem) => {
          const poLineCalc = receiveVerificationBreakdown.poEstimatedLineByRowKey[rem.rowKey];
          return {
            itemId: rem.itemId,
            itemName: rem.itemName,
            unit: rem.unit,
            orderedQty: rem.orderedQty,
            estimatedRate: rem.estimatedRate,
            estimatedAmount: poLineCalc?.finalAmount ?? Number((rem.orderedQty * rem.estimatedRate).toFixed(2)),
            removalReason: rem.removalReason || 'Removed from supplier bill verification',
            removedByUid: rem.removedByUid || actorUid,
            removedByName: rem.removedByName || actorName,
            removedAt: rem.removedAt || nowIso,
            wasAddedDuringVerification: Boolean(rem.addedDuringBillVerification),
          };
        }),
        ...receiveModal.removedAddedItems,
      ];

      // Capture final quantity updates in bill verification audit history
      const qtyUpdateAuditEntries: BillVerificationAuditEntry[] = [];
      receiveVerificationBreakdown.activeItems.forEach((it) => {
        if (it.addedDuringBillVerification) return;
        const expectedRemaining = Math.max(0, Number((it.orderedQty - it.previouslyReceivedQty).toFixed(2)));
        if (Math.abs(it.newlyReceivedQty - expectedRemaining) > 0.001) {
          qtyUpdateAuditEntries.push(
            createBillVerificationAuditEntry({
              action: 'QTY_UPDATED',
              itemId: it.itemId,
              itemName: it.itemName,
              unit: it.unit,
              originalQty: expectedRemaining,
              updatedQty: it.newlyReceivedQty,
              reason:
                it.newlyReceivedQty === 0
                  ? 'Delivered quantity set to 0 during bill verification'
                  : 'Adjusted delivered quantity during bill verification',
              isPoItem: true,
              actorUid,
              actorName,
              timestamp: nowIso,
            })
          );
        }
      });

      const finalAuditHistory: BillVerificationAuditEntry[] = [
        ...receiveModal.auditHistory,
        ...qtyUpdateAuditEntries,
      ];

      // Backend authoritative validation of GST, Discount, HSN/SAC, removed items, and totals
      await validatePurchaseCalculationsApi({
        restaurantId: activeRestaurantId,
        supplyType: receiveModal.supplyType,
        roundOffMode: receiveModal.roundOffMode,
        manualRoundOff: receiveModal.manualRoundOff,
        poEstimatedTotal: receivePoEstimateTotalValue,
        vendorInvoiceTotal: receiveModal.vendorInvoiceTotal,
        items: itemsReceiving.map((it) => ({
          itemId: it.itemId,
          itemName: it.itemName,
          quantity: it.newlyReceivedQty,
          rate: it.actualRate,
          discountEnabled: it.discountEnabled,
          discountType: it.discountType,
          discountValue: it.discountValue,
          gstEnabled: it.gstEnabled,
          gstPercent: it.gstPercent,
          hsnSac: it.hsnSac,
        })),
        removedItems: removedSnapshots,
      });

      // Upload invoice photo/PDF if provided
      let invoiceImageUrl = '';
      let invoiceImagePath = '';
      let invoiceFileName = receiveModal.invoiceImageFile?.name || '';
      let invoiceMimeType = receiveModal.invoiceImageFile?.type || '';

      if (receiveModal.invoiceImageFile) {
        const uploadRes = await uploadInvoiceImage(
          activeRestaurantId,
          receiveModal.po.id,
          receiveModal.invoiceImageFile
        );
        invoiceImageUrl = uploadRes.downloadUrl;
        invoiceImagePath = uploadRes.storagePath;
        invoiceFileName = uploadRes.fileName;
        invoiceMimeType = uploadRes.mimeType;
      }

      // Format payload for atomic receive transaction
      const lineItems: ReceiveOrderLineItem[] = receiveModal.items.map((it) => {
        const isRemoved = Boolean(it.removedFromBillVerification);
        const totalAfter = isRemoved
          ? it.previouslyReceivedQty
          : it.previouslyReceivedQty + it.newlyReceivedQty;
        const itemStatus: 'RECEIVED' | 'PARTIALLY_RECEIVED' | 'MISSING' =
          totalAfter >= it.orderedQty
            ? 'RECEIVED'
            : totalAfter > 0
            ? 'PARTIALLY_RECEIVED'
            : 'MISSING';
        const poLineComputed = receiveVerificationBreakdown.poEstimatedLineByRowKey[it.rowKey];

        return {
          itemId: it.itemId,
          itemName: it.itemName,
          unit: it.unit,
          category: it.category,
          orderedQty: it.orderedQty,
          newlyReceivedQty: isRemoved ? 0 : it.newlyReceivedQty,
          actualRate: it.actualRate,
          estimatedRate: it.estimatedRate,
          estimatedAmount: poLineComputed?.finalAmount || 0,
          itemStatus,
          discountEnabled: it.discountEnabled,
          discountType: it.discountType,
          discountValue: it.discountValue,
          gstEnabled: it.gstEnabled,
          gstPercent: it.gstPercent,
          hsnSac: it.hsnSac,
          addedDuringBillVerification: Boolean(it.addedDuringBillVerification),
          isCustomItem: Boolean(it.isCustomItem),
          createInventoryMaster: Boolean(it.createInventoryMaster),
          addedReason: it.addedReason,
          addedByUid: it.addedByUid,
          addedByName: it.addedByName,
          addedAt: it.addedAt,
          removedFromBillVerification: isRemoved,
          removalReason: it.removalReason,
          removedByUid: it.removedByUid,
          removedByName: it.removedByName,
          removedAt: it.removedAt,
        };
      });

      await receivePurchaseOrderTransaction({
        restaurantId: activeRestaurantId,
        poId: receiveModal.po.id,
        billNumber: receiveModal.billNumber.trim(),
        billDate: receiveModal.billDate,
        vendorInvoiceTotal: receiveModal.vendorInvoiceTotal,
        invoicePricingMode: receiveModal.pricingMode,
        supplyType: receiveModal.supplyType,
        roundOffMode: receiveModal.roundOffMode,
        manualRoundOff: receiveModal.manualRoundOff,
        isOverride: hasPriceHike || hasInvoiceTotalMismatch,
        overrideReason:
          receiveModal.overrideReason ||
          (hasPriceHike
            ? `Price hike confirmed by ${actorName}`
            : hasInvoiceTotalMismatch
            ? `Difference of ${currencySymbol}${invoiceDifference.toFixed(2)} verified on bill`
            : 'Normal inward receipt'),
        invoiceImageUrl,
        invoiceImagePath,
        invoiceFileName: invoiceFileName || undefined,
        invoiceMimeType: invoiceMimeType || undefined,
        overallDiscountAmount:
          receiveModal.overallDiscountAmount > 0 ? receiveModal.overallDiscountAmount : undefined,
        aiScanUsed: receiveModal.aiScanUsed || undefined,
        aiScanConfidence: receiveModal.aiScanConfidence,
        items: lineItems,
        removedItems: removedSnapshots,
        billVerificationAuditHistory: finalAuditHistory,
        recordedByUid: actorUid,
        recordedByName: actorName,
        priceHikeThresholdPercent: priceHikeThreshold,
        receiveSubmissionId: receiveSubmissionIdRef.current || undefined,
      });

      setReceiveModal((prev) => ({ ...prev, isOpen: false, isSubmitting: false }));
    } catch (err: any) {
      console.error('Failed to receive purchase order:', err);
      setReceiveModal((prev) => ({
        ...prev,
        isSubmitting: false,
        validationError:
          err?.message || 'Failed to complete goods inward transaction. Please try again.',
      }));
    } finally {
      receiveSubmitLockRef.current = false;
    }
  };

  // Filtered orders list
  const filteredOrders = orders.filter((o) => {
    if (statusFilter === 'ALL') return true;
    return normalizePurchaseOrderStatus(o.status ?? (o as any).poStatus ?? (o as any).orderStatus) === statusFilter;
  });

  const getStatusBadgeVariant = (status: PurchaseOrderStatus) => {
    switch (status) {
      case 'SENT':
        return 'success';
      case 'RECEIVED':
        return 'success';
      case 'PARTIALLY_RECEIVED':
        return 'info';
      case 'PENDING_SEND':
        return 'warning';
      case 'DRAFT':
        return 'neutral';
      case 'CANCELLED':
        return 'danger';
      default:
        return 'neutral';
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-white rounded-xl border border-stone-200 p-6 flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-bold text-stone-900 tracking-tight">
              Supplier Purchase Orders (PO)
            </h1>
            <Badge variant="neutral" size="sm">
              {orders.length} Total Orders
            </Badge>
          </div>
          <p className="text-xs text-stone-500 mt-1">
            End-to-end procurement: Create PO → Dispatch via WhatsApp Web → Inward Delivery & Invoice Verification → Automatic Stock & Costing Update.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Official WhatsApp Cloud API Status Indicator */}
          <div
            className={`flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold border ${
              whatsAppConnected
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                : 'bg-stone-50 text-stone-600 border-stone-200'
            }`}
            title={
              whatsAppConnected
                ? `Official WhatsApp Cloud API connected: ${whatsAppNumber}`
                : 'WhatsApp not connected. Owner can connect in Settings.'
            }
          >
            <MessageSquare className="w-3.5 h-3.5" />
            <span
              className={`w-2 h-2 rounded-full ${
                whatsAppConnected ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500'
              }`}
            />
            <span>
              {whatsAppConnected
                ? `WhatsApp Connected (${whatsAppNumber})`
                : 'WhatsApp Not Connected'}
            </span>
          </div>

          {canManagePo && (
            <button
              id="create-po-btn"
              onClick={openCreateModal}
              className="flex items-center gap-1.5 px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg text-xs font-semibold shadow-2xs transition-colors"
            >
              <Plus className="w-4 h-4" /> Create Purchase Order
            </button>
          )}
        </div>
      </div>

      {/* Success Confirmation Banner after Placing PO(s) */}
      {poSuccessNotice && (
        <div
          id="po-created-success-banner"
          role="status"
          className="rounded-xl bg-emerald-50 border border-emerald-200 p-4 flex items-start justify-between gap-3 text-xs text-emerald-950 shadow-2xs"
        >
          <div className="flex items-start gap-2.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="font-bold text-emerald-950">{poSuccessNotice.title}</p>
              <p className="text-emerald-800 leading-relaxed">{poSuccessNotice.detail}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setPoSuccessNotice(null)}
            className="p-1.5 rounded-lg hover:bg-emerald-100 text-emerald-700 shrink-0"
            aria-label="Dismiss success notice"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Filter Toolbar */}
      <div className="bg-white rounded-xl border border-stone-200 p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0">
          {(['ALL', 'DRAFT', 'PENDING_SEND', 'SENT', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED'] as const).map(
            (st) => {
              const count =
                st === 'ALL'
                  ? orders.length
                  : orders.filter((o) => normalizePurchaseOrderStatus(o.status ?? (o as any).poStatus ?? (o as any).orderStatus) === st).length;
              return (
                <button
                  key={st}
                  onClick={() => setStatusFilter(st)}
                  className={`px-3 py-1 text-xs rounded-lg font-medium whitespace-nowrap transition-colors ${
                    statusFilter === st
                      ? 'bg-amber-600 text-white shadow-2xs'
                      : 'bg-stone-100 text-stone-600 hover:bg-stone-200'
                  }`}
                >
                  {st.replace(/_/g, ' ')} ({count})
                </button>
              );
            }
          )}
        </div>
      </div>

      {/* Orders Grid */}
      <div className="space-y-4">
        {loading ? (
          <div className="text-center py-12 text-stone-400 text-xs">
            Loading real purchase orders from Firestore...
          </div>
        ) : filteredOrders.length === 0 ? (
          <div className="bg-white rounded-xl border border-stone-200 p-12 text-center text-stone-400">
            <FileSpreadsheet className="w-10 h-10 mx-auto mb-2 text-stone-300" />
            <p className="text-sm font-semibold text-stone-700">No Purchase Orders in this status</p>
            <p className="text-xs text-stone-400 mt-1">
              Create a supplier PO to replenish required items and dispatch directly via WhatsApp.
            </p>
          </div>
        ) : (
          filteredOrders.map((po) => {
            const vendor = vendors.find((v) => v.id === po.vendorId);
            const vendorPhone = po.vendorPhone || vendor?.phone || vendor?.mobile;
            const totalEst = po.estimatedTotal || po.totalEstimatedAmount || 0;
            const status = normalizePurchaseOrderStatus(po.status ?? (po as any).poStatus ?? (po as any).orderStatus);

            return (
              <div
                key={po.id}
                id={`po-card-${po.id}`}
                className="bg-white rounded-xl border border-stone-200 p-5 shadow-2xs space-y-4 hover:border-stone-300 transition-colors"
              >
                {/* PO Header Bar */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-stone-100">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="font-mono font-bold text-stone-900 text-sm">
                      {po.poNumber}
                    </span>
                    <span className="text-xs font-semibold text-stone-800">
                      • {po.vendorName}
                    </span>

                    {/* Status Badge */}
                    <span
                      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
                        status === 'SENT'
                          ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                          : status === 'RECEIVED'
                          ? 'bg-teal-100 text-teal-800 border border-teal-300'
                          : status === 'PARTIALLY_RECEIVED'
                          ? 'bg-sky-100 text-sky-800 border border-sky-300'
                          : status === 'PENDING_SEND'
                          ? 'bg-amber-100 text-amber-800 border border-amber-300'
                          : status === 'CANCELLED'
                          ? 'bg-rose-100 text-rose-800 border border-rose-300'
                          : 'bg-stone-100 text-stone-700 border border-stone-200'
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          status === 'SENT'
                            ? 'bg-emerald-600'
                            : status === 'RECEIVED'
                            ? 'bg-teal-600'
                            : status === 'PARTIALLY_RECEIVED'
                            ? 'bg-sky-600'
                            : status === 'PENDING_SEND'
                            ? 'bg-amber-600'
                            : 'bg-stone-400'
                        }`}
                      />
                      {status === 'RECEIVED' ? 'RECEIVED – BILL LOCKED' : status.replace(/_/g, ' ')}
                    </span>

                    {status === 'RECEIVED' && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-700 border border-slate-300">
                        <Lock className="w-3 h-3 text-slate-600" />
                        Locked
                      </span>
                    )}

                    {/* Vendor Contact pill */}
                    {vendorPhone ? (
                      <span className="inline-flex items-center gap-1 text-[11px] text-stone-500">
                        <Phone className="w-3 h-3 text-stone-400" />
                        {vendorPhone}
                      </span>
                    ) : (
                      <button
                        id={`btn-add-phone-${po.id}`}
                        onClick={() =>
                          setPhoneModal({
                            isOpen: true,
                            vendorId: po.vendorId,
                            vendorName: po.vendorName,
                            phone: '',
                            poIdPending: po.id,
                          })
                        }
                        className="text-[10px] text-amber-700 bg-amber-50 hover:bg-amber-100 px-2 py-0.5 rounded border border-amber-200"
                      >
                        + Add Phone
                      </button>
                    )}
                  </div>

                  {/* Actions according to Status */}
                  <div className="flex flex-wrap items-center gap-2">
                    {/* PDF Export always available */}
                    <button
                      id={`btn-pdf-${po.id}`}
                      onClick={() =>
                        exportPurchaseOrderPdf(
                          po,
                          activeRestaurant?.name || 'Restaurant',
                          currencySymbol,
                          activeRestaurant?.address,
                          activeRestaurant?.timezone
                        )
                      }
                      className="flex items-center gap-1 px-2.5 py-1.5 text-xs border border-stone-200 hover:bg-stone-50 rounded-lg text-stone-700 font-medium transition-colors shrink-0"
                    >
                      <Printer className="w-3.5 h-3.5" /> Print / PDF
                    </button>

                    {/* + ADD MORE ITEMS: OWNER & MANAGER on DRAFT, SENT, and PARTIALLY_RECEIVED POs */}
                    {canAddPoItems &&
                      (status === 'DRAFT' || status === 'SENT' || status === 'PARTIALLY_RECEIVED') && (
                        <button
                          id={`btn-add-more-items-${po.id}`}
                          onClick={() => setAddMoreItemsPo(po)}
                          className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-bold shadow-2xs transition-colors shrink-0"
                        >
                          <PackagePlus className="w-3.5 h-3.5" /> + ADD MORE ITEMS
                        </button>
                      )}

                    {/* DRAFT actions: Edit PO, WhatsApp Order, Cancel */}
                    {status === 'DRAFT' && canManagePo && (
                      <>
                        <button
                          id={`btn-edit-po-${po.id}`}
                          onClick={() => openEditPoModal(po)}
                          className="flex items-center gap-1 px-2.5 py-1.5 text-xs border border-stone-200 hover:bg-stone-50 rounded-lg text-stone-700 font-medium transition-colors shrink-0"
                        >
                          <Pencil className="w-3.5 h-3.5" /> Edit PO
                        </button>
                        <button
                          id={`btn-whatsapp-order-${po.id}`}
                          onClick={() => handleInitiateWhatsAppSend(po, { messageKind: 'INITIAL_PO' })}
                          className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-semibold shadow-2xs transition-colors shrink-0"
                        >
                          <MessageSquare className="w-3.5 h-3.5" /> WhatsApp Order
                        </button>
                        <button
                          id={`btn-cancel-po-${po.id}`}
                          onClick={() => handleCancelPo(po)}
                          className="px-2 py-1.5 text-xs text-stone-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors shrink-0"
                          title="Cancel Order"
                        >
                          <Ban className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}

                    {/* PENDING_SEND actions: show "Sending..." / disabled button */}
                    {status === 'PENDING_SEND' && (
                      <button
                        id={`btn-sending-${po.id}`}
                        disabled
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-amber-500/70 text-white rounded-lg font-semibold shadow-2xs opacity-80 cursor-not-allowed shrink-0"
                      >
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" /> Sending...
                      </button>
                    )}

                    {/* SEND UPDATED PO ON WHATSAPP: When items were added to SENT or PARTIALLY_RECEIVED PO */}
                    {(status === 'SENT' || status === 'PARTIALLY_RECEIVED') &&
                      canManagePo &&
                      (po.hasPendingWhatsAppUpdate ||
                        (Array.isArray(po.revisionHistory) && po.revisionHistory.length > 0)) && (
                        <button
                          id={`btn-send-updated-whatsapp-${po.id}`}
                          onClick={() =>
                            handleInitiateWhatsAppSend(po, {
                              messageKind: 'UPDATED_PO',
                              updatedMode: 'FULL_UPDATED',
                            })
                          }
                          className={`flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg font-bold shadow-2xs transition-colors shrink-0 ${
                            po.hasPendingWhatsAppUpdate
                              ? 'bg-emerald-600 hover:bg-emerald-700 text-white ring-2 ring-emerald-300'
                              : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300'
                          }`}
                        >
                          <Send className="w-3.5 h-3.5" /> SEND UPDATED PO ON WHATSAPP
                        </button>
                      )}

                    {/* SENT actions: show "Receive Order" */}
                    {status === 'SENT' && canReceivePo && (
                      <button
                        id={`btn-receive-order-${po.id}`}
                        onClick={() => openReceiveModal(po)}
                        className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs bg-teal-600 hover:bg-teal-700 text-white rounded-lg font-semibold shadow-2xs transition-colors shrink-0"
                      >
                        <PackageCheck className="w-4 h-4" /> Receive Order
                      </button>
                    )}

                    {/* PARTIALLY_RECEIVED actions: show "Receive Order" */}
                    {status === 'PARTIALLY_RECEIVED' && canReceivePo && (
                      <button
                        id={`btn-receive-order-partial-${po.id}`}
                        onClick={() => openReceiveModal(po)}
                        className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs bg-sky-600 hover:bg-sky-700 text-white rounded-lg font-semibold shadow-2xs transition-colors shrink-0"
                      >
                        <PackageCheck className="w-4 h-4" /> Receive Pending Items
                      </button>
                    )}

                    {/* RECEIVED: Locked PO — View Details + Create New PO */}
                    {status === 'RECEIVED' && (
                      <>
                        <button
                          id={`btn-view-receiving-${po.id}`}
                          onClick={() => openReceiveModal(po)}
                          className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-stone-100 hover:bg-stone-200 text-stone-700 rounded-lg font-medium border border-stone-200 transition-colors shrink-0"
                        >
                          <FileCheck className="w-3.5 h-3.5 text-teal-600" />
                          {po.billNumber ? `Bill #${po.billNumber} • View Details` : 'View Receiving Details'}
                        </button>
                        {canManagePo && (
                          <button
                            id={`btn-create-new-po-from-locked-${po.id}`}
                            onClick={() => setIsCreateOpen(true)}
                            className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded-lg font-bold transition-colors shrink-0"
                          >
                            <Plus className="w-3.5 h-3.5" /> Create New PO
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {/* Items Table */}
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs text-stone-600">
                    <thead className="text-[10px] uppercase text-stone-400 border-b border-stone-100">
                      <tr>
                        <th className="py-2 px-2">Item</th>
                        <th className="py-2 px-2 text-right">Ordered Qty</th>
                        {(status === 'RECEIVED' || status === 'PARTIALLY_RECEIVED') && (
                          <>
                            <th className="py-2 px-2 text-right text-teal-700">Received</th>
                            <th className="py-2 px-2 text-right text-amber-700">Pending</th>
                            <th className="py-2 px-2 text-right">Actual Rate</th>
                          </>
                        )}
                        <th className="py-2 px-2 text-right">Est. Rate</th>
                        <th className="py-2 px-2 text-right">Amount</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-stone-50">
                      {(po.items || []).map((item, i) => {
                        const ordered = Number(item.orderedQty || item.recommendedQuantity || 0) || 0;
                        const received = Number(item.receivedQty || 0) || 0;
                        const pending = Math.max(0, Number((ordered - received).toFixed(2)));
                        const estRate = Number(item.estimatedRate || 0) || 0;
                        const actualRate = Number(item.actualRate || estRate) || 0;
                        const isReceivedStatus =
                          status === 'RECEIVED' || status === 'PARTIALLY_RECEIVED';
                        const lineAmount = isReceivedStatus
                          ? Number(
                              (
                                item.actualFinalAmount ??
                                Number((received * actualRate).toFixed(2))
                              ).toFixed(2)
                            )
                          : Number(
                              (
                                item.finalAmount ??
                                item.estimatedAmount ??
                                Number((ordered * estRate).toFixed(2))
                              ).toFixed(2)
                            );
                        const itemGstPct = isReceivedStatus
                          ? Number(item.actualGstPercent ?? item.gstPercent ?? 0)
                          : Number(item.gstPercent ?? 0);
                        const itemDiscAmt = isReceivedStatus
                          ? Number(item.actualDiscountAmount ?? item.discountAmount ?? 0)
                          : Number(item.discountAmount ?? 0);
                        const itemHsn = isReceivedStatus
                          ? item.actualHsnSac || item.hsnSac || ''
                          : item.hsnSac || '';

                        return (
                          <tr
                            key={`${item.itemId || item.itemName}_${i}`}
                            className={`hover:bg-stone-50/60 ${
                              item.isAddedAfterCreation ? 'bg-indigo-50/30' : ''
                            }`}
                          >
                            <td className="py-2 px-2 font-medium text-stone-800">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span>{item.itemName}</span>
                                {itemHsn && (
                                  <span className="text-[10px] font-mono text-stone-500 bg-stone-100 px-1.5 py-0.5 rounded">
                                    HSN {itemHsn}
                                  </span>
                                )}
                                {itemDiscAmt > 0 && (
                                  <span className="text-[10px] font-mono font-semibold text-amber-800 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200">
                                    Disc -{currencySymbol}{itemDiscAmt.toFixed(2)}
                                  </span>
                                )}
                                {itemGstPct > 0 && (
                                  <span className="text-[10px] font-mono font-semibold text-teal-800 bg-teal-50 px-1.5 py-0.5 rounded border border-teal-200">
                                    GST {itemGstPct}%
                                  </span>
                                )}
                                {item.isAddedAfterCreation && (
                                  <span
                                    title={
                                      item.addedAt
                                        ? `Added by ${item.addedByName || 'Manager'} on ${new Date(
                                            item.addedAt
                                          ).toLocaleString('en-IN')}`
                                        : 'Added after PO creation'
                                    }
                                    className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-100 text-indigo-800 border border-indigo-200"
                                  >
                                    Added Later
                                  </span>
                                )}
                                {item.isCustomItem && (
                                  <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-800">
                                    Custom
                                  </span>
                                )}
                                {item.removedFromBillVerification && (
                                  <span
                                    title={item.removalReason || 'Removed during supplier bill verification'}
                                    className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-100 text-rose-800 border border-rose-200"
                                  >
                                    Removed from Bill Verification
                                  </span>
                                )}
                              </div>
                              {item.removedFromBillVerification && item.removalReason && (
                                <p className="text-[10px] text-rose-700 mt-0.5">
                                  Reason: {item.removalReason}
                                </p>
                              )}
                            </td>
                            <td className="py-2 px-2 text-right font-bold text-stone-900">
                              {ordered} {item.unit}
                            </td>
                            {isReceivedStatus && (
                              <>
                                <td className="py-2 px-2 text-right font-semibold text-teal-700">
                                  {received} {item.unit}
                                </td>
                                <td className="py-2 px-2 text-right font-semibold text-amber-700">
                                  {pending > 0 ? `${pending} ${item.unit}` : '—'}
                                </td>
                                <td className="py-2 px-2 text-right text-stone-700 font-mono">
                                  {currencySymbol}
                                  {actualRate.toFixed(2)}
                                </td>
                              </>
                            )}
                            <td className="py-2 px-2 text-right text-stone-500 font-mono">
                              {currencySymbol}
                              {estRate.toFixed(2)}
                            </td>
                            <td className="py-2 px-2 text-right font-semibold text-stone-900 font-mono">
                              {currencySymbol}
                              {lineAmount.toFixed(2)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Extra Items Added During Supplier Bill Verification */}
                {Array.isArray(po.extraBilledItems) && po.extraBilledItems.length > 0 && (
                  <div className="p-2.5 rounded-xl bg-indigo-50/70 border border-indigo-200/80 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-bold text-indigo-950">
                      <span className="inline-flex items-center gap-1.5">
                        <PackagePlus className="w-3.5 h-3.5 text-indigo-700" />
                        Added During Bill Verification ({po.extraBilledItems.length})
                      </span>
                      <span className="text-[10px] font-semibold text-indigo-700">
                        Billed on Supplier Invoice (Not in original PO)
                      </span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                      {po.extraBilledItems.map((ex, idx) => (
                        <div
                          key={`${ex.itemId}_${idx}`}
                          className="flex items-center justify-between gap-2 bg-white px-2.5 py-1.5 rounded-lg border border-indigo-100 text-[11px]"
                        >
                          <div className="min-w-0">
                            <span className="font-bold text-stone-900">{ex.itemName}</span>
                            <span className="text-stone-500 ml-1.5 font-mono">
                              {ex.quantity} {ex.unit} @ {currencySymbol}{Number(ex.actualRate || 0).toFixed(2)}
                            </span>
                          </div>
                          <span className="font-bold text-indigo-900 font-mono shrink-0">
                            {currencySymbol}{Number(ex.finalAmount || 0).toFixed(2)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Protected Confirmed Receiving History (for partial & full deliveries) */}
                {Array.isArray(po.receivingHistory) && po.receivingHistory.length > 0 && (
                  <div className="p-2.5 rounded-xl bg-teal-50/60 border border-teal-200/80 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] font-bold text-teal-900">
                      <span className="inline-flex items-center gap-1.5">
                        <Lock className="w-3.5 h-3.5 text-teal-700" />
                        Confirmed Receiving Entries ({po.receivingHistory.length}) — Protected &amp; Locked
                      </span>
                      <span className="text-[10px] font-semibold text-teal-700">
                        View full details in Bill Records
                      </span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                      {po.receivingHistory.map((entry, idx) => (
                        <div
                          key={entry.id || idx}
                          className="flex items-center justify-between gap-2 bg-white px-2.5 py-1.5 rounded-lg border border-teal-100 text-[11px]"
                        >
                          <div className="min-w-0">
                            <span className="font-bold text-stone-900">
                              #{idx + 1} Bill {entry.billNumber}
                            </span>
                            <span className="text-stone-500 ml-1.5">
                              {new Date(entry.receivedAt).toLocaleDateString('en-IN')} • {entry.itemsReceivedCount} item(s)
                            </span>
                          </div>
                          <span className="font-bold text-teal-800 font-mono shrink-0">
                            {currencySymbol}
                            {Number(entry.receivedAmount || 0).toFixed(2)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Footer Metadata */}
                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 text-xs pt-2 border-t border-stone-100 text-stone-500">
                  <div className="flex flex-wrap items-center gap-3 text-[11px]">
                    <span>Created: {new Date(po.createdAt).toLocaleDateString()}</span>
                    <span>• {(po.items || []).length} items</span>
                    {po.supplyType && (
                      <span className="text-stone-600 font-semibold">
                        • {po.supplyType === 'INTER_STATE' ? 'Inter-State (IGST)' : 'Intra-State (CGST+SGST)'}
                      </span>
                    )}
                    {Number(po.totalDiscount || 0) > 0 && (
                      <span className="text-amber-700 font-mono">
                        • Disc: -{currencySymbol}{Number(po.totalDiscount).toFixed(2)}
                      </span>
                    )}
                    {Number(po.totalGst || 0) > 0 && (
                      <span className="text-teal-700 font-mono">
                        • GST: {currencySymbol}{Number(po.totalGst).toFixed(2)}
                      </span>
                    )}
                    {po.lastItemsAddedAt && (
                      <span className="text-indigo-700 font-semibold">
                        • Updated: {new Date(po.lastItemsAddedAt).toLocaleDateString()} by{' '}
                        {po.lastItemsAddedByName || 'Manager'}
                      </span>
                    )}
                    {po.sentAt && (
                      <span className="text-emerald-700">
                        • Dispatched: {new Date(po.sentAt).toLocaleDateString()}
                      </span>
                    )}
                    {po.receivedAt && (
                      <span className="text-teal-700">
                        • Received: {new Date(po.receivedAt).toLocaleDateString()} by{' '}
                        {po.receivedByName || 'Staff'}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-4">
                    <span className="text-stone-500 font-mono">
                      Est. PO Amount: {currencySymbol}
                      {totalEst.toFixed(2)}
                    </span>
                    {po.actualReceivedTotal ? (
                      <span className="font-bold text-teal-800 text-sm font-mono">
                        Actual Bill: {currencySymbol}
                        {po.actualReceivedTotal.toFixed(2)}
                      </span>
                    ) : null}
                  </div>
                </div>

                {/* Official WhatsApp Cloud API Delivery Timeline & History */}
                <WhatsAppPoHistory
                  restaurantId={activeRestaurantId}
                  po={po}
                  onResend={(target) =>
                    handleInitiateWhatsAppSend(target, {
                      messageKind:
                        target.hasPendingWhatsAppUpdate ||
                        (Array.isArray(target.revisionHistory) && target.revisionHistory.length > 0)
                          ? 'UPDATED_PO'
                          : 'RESEND_PO',
                    })
                  }
                  isSending={whatsappModal.isSending && whatsappModal.po?.id === po.id}
                />
              </div>
            );
          })
        )}
      </div>

      {/* ADD MORE ITEMS TO EXISTING PO MODAL */}
      {activeRestaurantId && addMoreItemsPo && (
        <AddMorePoItemsModal
          restaurantId={activeRestaurantId}
          po={addMoreItemsPo}
          items={items}
          vendors={vendors}
          userUid={user?.uid || 'system'}
          userName={userProfile?.name || user?.displayName || 'Manager'}
          onClose={() => setAddMoreItemsPo(null)}
          onSuccess={(result) => {
            const targetPoNum = addMoreItemsPo.poNumber;
            setAddMoreItemsPo(null);
            const parts: string[] = [];
            if (result.addedToCurrentPoCount > 0) {
              parts.push(
                `Added ${result.addedToCurrentPoCount} item(s) to PO ${targetPoNum}.`
              );
            }
            if (result.createdSeparatePoNumbers.length > 0) {
              parts.push(
                `Created separate PO(s) for other vendor(s): ${result.createdSeparatePoNumbers.join(', ')}.`
              );
            }
            if (result.poWasSentOrPartial && result.addedToCurrentPoCount > 0) {
              parts.push(
                'Use "SEND UPDATED PO ON WHATSAPP" on this PO card when ready to notify the vendor.'
              );
            }
            setPoSuccessNotice({
              title: `Purchase Order ${targetPoNum} updated successfully`,
              detail: parts.join(' '),
            });
          }}
        />
      )}

      {/* ------------------------------------------------------------------- */}
      {/* FULL-SCREEN SMART SUPPLIER-WISE PURCHASE ORDER WORKSPACE            */}
      {/* ------------------------------------------------------------------- */}
      {activeRestaurantId && (
        <SmartSupplierPoWorkspace
          isOpen={isCreateOpen}
          onClose={() => setIsCreateOpen(false)}
          restaurantId={activeRestaurantId}
          restaurantName={activeRestaurant?.name || 'STOQO Restaurant'}
          currencySymbol={currencySymbol}
          items={items}
          vendors={vendors}
          userUid={user?.uid || 'system'}
          userName={userProfile?.name || user?.displayName || 'Authorized User'}
          userRole={activeRole}
          whatsAppConnected={whatsAppConnected}
          onOrderSentOrUpdated={() => {
            if (statusFilter === 'DRAFT') {
              setStatusFilter('ALL');
            }
          }}
          onOrdersCreated={(createdOrders: CreatedPurchaseOrderSummary[]) => {
            setIsCreateOpen(false);
            if (statusFilter !== 'ALL' && statusFilter !== 'DRAFT') {
              setStatusFilter('ALL');
            }
            if (createdOrders.length === 1) {
              const po = createdOrders[0];
              setPoSuccessNotice({
                title: `Purchase Order ${po.poNumber} created successfully`,
                detail: `Created for ${po.vendorName} (${po.itemCount} ${
                  po.itemCount === 1 ? 'item' : 'items'
                }). You can review, edit, print/PDF, or send it via WhatsApp from the list below.`,
              });
            } else if (createdOrders.length > 1) {
              const summaryList = createdOrders
                .map((p) => `${p.poNumber} (${p.vendorName})`)
                .join(', ');
              setPoSuccessNotice({
                title: `${createdOrders.length} Supplier Purchase Orders created successfully`,
                detail: `${summaryList}. Each vendor order is ready below to review, print/PDF, or send via WhatsApp.`,
              });
            }
          }}
        />
      )}

      {/* ------------------------------------------------------------------- */}
      {/* MODAL 2: VENDOR PHONE CONFIGURATION                                 */}
      {/* ------------------------------------------------------------------- */}
      <Modal
        isOpen={phoneModal.isOpen}
        onClose={() => setPhoneModal({ isOpen: false, vendorId: '', vendorName: '', phone: '' })}
        title="Vendor WhatsApp Number Required"
        subtitle={`Configure mobile number for ${phoneModal.vendorName}`}
        maxWidth="md"
      >
        <form onSubmit={handleSaveVendorPhone} className="space-y-4">
          <div className="p-3 bg-amber-50 rounded-xl border border-amber-200 flex items-start gap-2.5 text-xs text-amber-800">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <p>
              WhatsApp purchase orders require a valid phone number with country code (e.g., 919876543210 or 9876543210).
            </p>
          </div>

          <div>
            <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
              WhatsApp Mobile Number *
            </label>
            <input
              type="tel"
              required
              placeholder="e.g. 9876543210"
              value={phoneModal.phone}
              onChange={(e) => setPhoneModal((p) => ({ ...p, phone: e.target.value }))}
              className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg focus:outline-none focus:border-amber-500 font-mono"
            />
          </div>

          <div className="pt-2 flex justify-end gap-2 border-t border-stone-100">
            <button
              type="button"
              onClick={() => setPhoneModal({ isOpen: false, vendorId: '', vendorName: '', phone: '' })}
              className="px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-100 rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold rounded-lg shadow-xs"
            >
              Save & Proceed
            </button>
          </div>
        </form>
      </Modal>

      {/* ------------------------------------------------------------------- */}
      {/* MODAL 3: WHATSAPP ORDER DISPATCH (ONLY ITEM + QUANTITY + UNIT)       */}
      {/* ------------------------------------------------------------------- */}
      <Modal
        isOpen={whatsappModal.isOpen}
        onClose={() => setWhatsappModal((prev) => ({ ...prev, isOpen: false }))}
        title={
          whatsappModal.messageKind === 'UPDATED_PO'
            ? `Send Updated PO on WhatsApp${whatsappModal.poRevisionTag ? ` (${whatsappModal.poRevisionTag})` : ''}`
            : 'WhatsApp Order'
        }
        subtitle={`Purchase Order ${whatsappModal.po?.poNumber || ''} • ${whatsappModal.po?.vendorName || ''}`}
        maxWidth="lg"
      >
        <div className="space-y-4 text-xs">
          {/* Vendor Details Banner */}
          <div className="p-3 bg-stone-50 rounded-xl border border-stone-200 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-bold text-stone-500 uppercase tracking-wide">Vendor:</span>
              <span className="font-semibold text-stone-900 text-xs">{whatsappModal.po?.vendorName}</span>
            </div>
            <div className="flex items-center gap-1.5 font-mono text-stone-700 bg-white px-2.5 py-1 rounded-md border border-stone-200 text-xs">
              <Smartphone className="w-3.5 h-3.5 text-emerald-600" />
              <span>{whatsappModal.vendorPhone}</span>
            </div>
          </div>

          {/* Updated PO Mode Toggle (Full Updated List vs Newly Added Items Only) */}
          {whatsappModal.messageKind === 'UPDATED_PO' && whatsappModal.po && (
            <div className="p-3 bg-indigo-50 rounded-xl border border-indigo-200 space-y-2">
              <p className="font-bold text-indigo-950 text-xs">
                Updated PO Message Format (Item Names, Quantities &amp; Units ONLY)
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (!whatsappModal.po) return;
                    const text = buildUpdatedPoWhatsAppMessage(
                      whatsappModal.po,
                      activeRestaurant?.name || 'STOQO',
                      'FULL_UPDATED'
                    );
                    setWhatsappModal((prev) => ({
                      ...prev,
                      updatedMode: 'FULL_UPDATED',
                      messageText: text,
                    }));
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                    whatsappModal.updatedMode === 'FULL_UPDATED'
                      ? 'bg-indigo-600 text-white border-indigo-600'
                      : 'bg-white text-indigo-800 border-indigo-200 hover:bg-indigo-100'
                  }`}
                >
                  Complete Updated Order List
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (!whatsappModal.po) return;
                    const text = buildUpdatedPoWhatsAppMessage(
                      whatsappModal.po,
                      activeRestaurant?.name || 'STOQO',
                      'ADDED_ONLY'
                    );
                    setWhatsappModal((prev) => ({
                      ...prev,
                      updatedMode: 'ADDED_ONLY',
                      messageText: text,
                    }));
                  }}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                    whatsappModal.updatedMode === 'ADDED_ONLY'
                      ? 'bg-indigo-600 text-white border-indigo-600'
                      : 'bg-white text-indigo-800 border-indigo-200 hover:bg-indigo-100'
                  }`}
                >
                  Newly Added Items Only
                </button>
              </div>
            </div>
          )}

          {/* Automatic Mode Status Notice */}
          {whatsappModal.isNotConnected ? (
            <div className="p-3 bg-amber-50 rounded-xl border border-amber-200 flex items-start gap-2.5 text-amber-900">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-bold text-xs text-amber-950">
                  Automatic WhatsApp is not configured. Use Manual WhatsApp.
                </p>
                <p className="text-[11px] text-amber-800">
                  Official WhatsApp Cloud API is not connected. Use <strong>Open in WhatsApp</strong> below to send the order message directly to the vendor from your device.
                </p>
              </div>
            </div>
          ) : (
            <div className="p-3 bg-emerald-50 rounded-xl border border-emerald-200 flex items-start gap-2.5 text-emerald-900">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-bold text-xs text-emerald-950">
                  Official WhatsApp Cloud API Ready
                </p>
                <p className="text-[11px] text-emerald-800">
                  Order message containing only items, quantities, and units will be sent directly to vendor&apos;s registered WhatsApp number. Original message history is preserved separately.
                </p>
              </div>
            </div>
          )}

          {/* Error Banner */}
          {whatsappModal.errorMessage && (
            <div className="p-3 bg-rose-50 rounded-xl border border-rose-200 flex items-start gap-2 text-rose-800">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-xs">WhatsApp Dispatch Error:</p>
                <p className="text-[11px] mt-0.5">{whatsappModal.errorMessage}</p>
              </div>
            </div>
          )}

          {/* Pure Text PO Message Preview (ITEM + QTY + UNIT ONLY • NO PRICES) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-bold text-stone-700 uppercase tracking-wider flex items-center gap-1.5">
                <MessageSquare className="w-3.5 h-3.5 text-emerald-600" />
                WhatsApp Message (Item + Qty + Unit only)
              </label>
              <span className="text-[10px] font-semibold text-stone-500 bg-stone-100 px-2 py-0.5 rounded">
                {whatsappModal.po?.items?.length || 0} ITEMS • NO PRICES / NO PDF
              </span>
            </div>

            <div className="p-4 bg-stone-900 text-emerald-400 font-mono text-[11px] rounded-xl border border-stone-800 whitespace-pre overflow-x-auto max-h-72 select-text leading-relaxed shadow-inner">
              {whatsappModal.messageText}
            </div>
            <p className="text-[10px] text-stone-500 italic">
              * Rates, prices, totals, and PDF attachments are strictly excluded from WhatsApp PO messages.
            </p>
          </div>

          {/* Explicit Confirmation Gate for Updated PO WhatsApp Dispatch */}
          {whatsappModal.messageKind === 'UPDATED_PO' && (
            <label className="flex items-start gap-2.5 p-3 rounded-xl bg-amber-50 border border-amber-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={whatsappModal.confirmedSend}
                onChange={(e) =>
                  setWhatsappModal((prev) => ({
                    ...prev,
                    confirmedSend: e.target.checked,
                    errorMessage: '',
                  }))
                }
                className="mt-0.5 h-4 w-4 rounded border-amber-400 text-emerald-600 focus:ring-emerald-500"
              />
              <span className="text-xs font-semibold text-amber-950">
                I have reviewed this updated item list and confirm sending the Updated Purchase Order on WhatsApp to {whatsappModal.po?.vendorName} ({whatsappModal.vendorPhone}).
              </span>
            </label>
          )}

          {/* Action Buttons: Cancel, Open in WhatsApp, Send WhatsApp Order */}
          <div className="pt-3 border-t border-stone-200 flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setWhatsappModal((prev) => ({ ...prev, isOpen: false }))}
              className="px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-100 rounded-lg transition-colors"
            >
              Cancel
            </button>

            <div className="flex flex-wrap items-center gap-2">
              {/* Fallback / Manual Open in WhatsApp */}
              <button
                type="button"
                disabled={whatsappModal.messageKind === 'UPDATED_PO' && !whatsappModal.confirmedSend}
                onClick={handleOpenInWhatsAppManual}
                className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg shadow-2xs disabled:opacity-50 transition-colors"
              >
                <MessageSquare className="w-3.5 h-3.5 text-emerald-600" />
                Open in WhatsApp
              </button>

              {/* Automatic Mode: Send via Cloud API */}
              {!whatsappModal.isNotConnected && (
                <button
                  type="button"
                  disabled={
                    whatsappModal.isSending ||
                    (whatsappModal.messageKind === 'UPDATED_PO' && !whatsappModal.confirmedSend)
                  }
                  onClick={handleExecuteWhatsAppSend}
                  className="flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg shadow-2xs disabled:opacity-50 transition-colors"
                >
                  {whatsappModal.isSending ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      Sending WhatsApp Order...
                    </>
                  ) : (
                    <>
                      <Send className="w-3.5 h-3.5" />
                      {whatsappModal.messageKind === 'UPDATED_PO'
                        ? 'Confirm & Send Updated PO'
                        : 'Send WhatsApp Order'}
                    </>
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      </Modal>

      {/* ------------------------------------------------------------------- */}
      {/* MODAL 4: RECEIVE ORDER & ACTUAL SUPPLIER INVOICE VERIFICATION       */}
      {/* ------------------------------------------------------------------- */}
      {(() => {
        const isReadOnlyReceived =
          normalizePurchaseOrderStatus(
            receiveModal.po?.status ??
              (receiveModal.po as any)?.poStatus ??
              (receiveModal.po as any)?.orderStatus
          ) === 'RECEIVED';
        const isUsingPoValues = receiveModal.pricingMode === 'USE_PO_VALUES';

        return (
          <Modal
            isOpen={receiveModal.isOpen}
            onClose={() => setReceiveModal((prev) => ({ ...prev, isOpen: false }))}
            title={
              isReadOnlyReceived
                ? `Received Order Details — ${receiveModal.po?.poNumber || ''}`
                : 'Receive Order & Supplier Bill Verification'
            }
            subtitle={
              isReadOnlyReceived
                ? `Completed delivery from ${receiveModal.po?.vendorName || ''} (view-only — stock & bill already recorded)`
                : `Verify goods delivery and supplier GST/discount invoice for ${receiveModal.po?.poNumber} (${receiveModal.po?.vendorName})`
            }
            maxWidth="4xl"
          >
            <form onSubmit={handleConfirmReceiveOrder} className="space-y-4">
              {isReadOnlyReceived && (
                <div className="p-3 bg-teal-50 border border-teal-200 rounded-xl flex items-center gap-2 text-xs text-teal-900">
                  <CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0" />
                  <span>
                    This Purchase Order has already been received and recorded in <strong>Bill Records</strong>
                    {receiveModal.po?.billNumber ? ` (Bill #${receiveModal.po.billNumber})` : ''}. Reopening this screen does not duplicate the bill or alter stock.
                  </span>
                </div>
              )}

              {receiveModal.validationError && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-2 text-xs text-rose-800">
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{receiveModal.validationError}</span>
                </div>
              )}

              {/* Option A vs Option B Mode Switcher + Supply Type */}
              {!isReadOnlyReceived && (
                <div className="p-3.5 bg-stone-50 rounded-xl border border-stone-200 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div>
                      <p className="text-xs font-bold text-stone-900">
                        Supplier Invoice Pricing Mode
                      </p>
                      <p className="text-[11px] text-stone-500">
                        Original Purchase Order estimates are always preserved separately from the actual supplier bill.
                      </p>
                    </div>
                    <SupplyTypeSelector
                      value={receiveModal.supplyType}
                      onChange={(nextSupply) =>
                        setReceiveModal((prev) => {
                          const nextFinal = recomputeReceiveFinalTotal(
                            prev.items,
                            nextSupply,
                            prev.roundOffMode,
                            prev.manualRoundOff
                          );
                          return {
                            ...prev,
                            supplyType: nextSupply,
                            pricingMode: 'ACTUAL_SUPPLIER_INVOICE',
                            vendorInvoiceTotal: prev.vendorTotalManuallyEdited
                              ? prev.vendorInvoiceTotal
                              : nextFinal,
                          };
                        })
                      }
                      compact
                      idPrefix="receive-po-supply"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      id="receive-mode-use-po"
                      onClick={() => handleReceivePricingModeChange('USE_PO_VALUES')}
                      className={`p-3 rounded-xl border text-left transition-colors ${
                        isUsingPoValues
                          ? 'bg-teal-50 border-teal-600 ring-1 ring-teal-600/20'
                          : 'bg-white border-stone-200 hover:bg-stone-50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-stone-900">
                          Option A: Use Purchase Order Values
                        </span>
                        {isUsingPoValues && (
                          <CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0" />
                        )}
                      </div>
                      <p className="text-[11px] text-stone-500 mt-0.5">
                        Auto-fill item rates, discounts, and GST directly from the Purchase Order.
                      </p>
                    </button>

                    <button
                      type="button"
                      id="receive-mode-actual-invoice"
                      onClick={() => handleReceivePricingModeChange('ACTUAL_SUPPLIER_INVOICE')}
                      className={`p-3 rounded-xl border text-left transition-colors ${
                        !isUsingPoValues
                          ? 'bg-amber-50 border-amber-600 ring-1 ring-amber-600/20'
                          : 'bg-white border-stone-200 hover:bg-stone-50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-stone-900">
                          Option B: Enter Actual Supplier Invoice Values
                        </span>
                        {!isUsingPoValues && (
                          <CheckCircle2 className="w-4 h-4 text-amber-600 shrink-0" />
                        )}
                      </div>
                      <p className="text-[11px] text-stone-500 mt-0.5">
                        Modify received qty, actual rate, discount (% or {currencySymbol}), GST %, HSN/SAC, and round off.
                      </p>
                    </button>
                  </div>
                </div>
              )}

              {/* Bill Info Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3 bg-stone-50 rounded-xl border border-stone-200">
                <div>
                  <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                    Vendor Bill / Invoice # *
                  </label>
                  <input
                    type="text"
                    required
                    disabled={isReadOnlyReceived}
                    placeholder="e.g. INV-45821"
                    value={receiveModal.billNumber}
                    onChange={(e) =>
                      setReceiveModal((prev) => ({
                        ...prev,
                        billNumber: e.target.value,
                        validationError: null,
                      }))
                    }
                    className="w-full px-3 py-1.5 text-xs border border-stone-300 rounded-lg bg-white font-mono font-bold focus:outline-none focus:border-teal-500 disabled:bg-stone-100 disabled:text-stone-600"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                    Invoice Date *
                  </label>
                  <input
                    type="date"
                    required
                    disabled={isReadOnlyReceived}
                    value={receiveModal.billDate}
                    onChange={(e) =>
                      setReceiveModal((prev) => ({ ...prev, billDate: e.target.value }))
                    }
                    className="w-full px-3 py-1.5 text-xs border border-stone-300 rounded-lg bg-white focus:outline-none focus:border-teal-500 disabled:bg-stone-100 disabled:text-stone-600"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider">
                      Printed Bill Total ({currencySymbol}) *
                    </label>
                    {!isReadOnlyReceived && hasInvoiceTotalMismatch && (
                      <button
                        type="button"
                        onClick={() =>
                          setReceiveModal((prev) => ({
                            ...prev,
                            vendorInvoiceTotal: calculatedInvoiceTotal,
                            vendorTotalManuallyEdited: false,
                          }))
                        }
                        className="text-[10px] font-bold text-teal-700 hover:underline"
                      >
                        Match {currencySymbol}{calculatedInvoiceTotal.toFixed(2)}
                      </button>
                    )}
                  </div>
                  <input
                    type="number"
                    step="0.01"
                    required
                    disabled={isReadOnlyReceived}
                    placeholder="Printed invoice total"
                    value={receiveModal.vendorInvoiceTotal || ''}
                    onChange={(e) =>
                      setReceiveModal((prev) => ({
                        ...prev,
                        vendorInvoiceTotal: Number(e.target.value) || 0,
                        vendorTotalManuallyEdited: true,
                        validationError: null,
                      }))
                    }
                    className="w-full px-3 py-1.5 text-xs border border-stone-300 rounded-lg bg-white font-mono font-bold text-right focus:outline-none focus:border-teal-500 disabled:bg-stone-100 disabled:text-stone-600"
                  />
                </div>
              </div>

              {/* AI Supplier Bill Scanner + PO Match Banner */}
              {!isReadOnlyReceived && (
                <div className="p-3.5 rounded-xl bg-indigo-50/60 border border-indigo-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-bold text-indigo-950">
                        AI Supplier Bill Scanner &amp; PO Matcher
                      </span>
                      {receiveModal.aiScanUsed && receiveModal.aiMatchSummary && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-white border border-indigo-200 text-indigo-900">
                          Matched: {receiveModal.aiMatchSummary.matchedCount} · Mismatched:{' '}
                          {receiveModal.aiMatchSummary.mismatchedCount} · Additional:{' '}
                          {receiveModal.aiMatchSummary.additionalCount}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-indigo-800">
                      Scan supplier PDF, gallery photo, or camera shot to auto-fill billed quantities, rates, item-wise GST, and additional items.
                    </p>
                  </div>
                  <button
                    id="po-receive-ai-scan-btn"
                    type="button"
                    onClick={() =>
                      setReceiveModal((prev) => ({
                        ...prev,
                        isAiScannerOpen: true,
                        validationError: null,
                      }))
                    }
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#0D2149] hover:bg-[#16336e] text-white text-xs font-bold shadow-2xs shrink-0"
                  >
                    <Sparkles className="w-3.5 h-3.5 text-[#FF5A1F]" />
                    Scan Supplier Bill (AI)
                  </button>
                </div>
              )}

              {/* Duplicate Bill Alert */}
              {!isReadOnlyReceived && receiveDuplicateCheck.isDuplicate && (
                <div className="p-3 bg-rose-50 border border-rose-300 rounded-xl flex items-start gap-2 text-xs text-rose-900">
                  <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{receiveDuplicateCheck.reason}</span>
                </div>
              )}

              {/* Upload Bill / Invoice PDF or Photo */}
              {!isReadOnlyReceived ? (
                <div className="p-3 border border-stone-200 rounded-xl space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold text-stone-700 uppercase tracking-wider flex items-center gap-1.5">
                      <Camera className="w-3.5 h-3.5 text-stone-500" />
                      Original Supplier Bill (PDF or Photo)
                    </label>
                    {(receiveModal.invoiceImagePreview || receiveModal.invoiceImageFile) && (
                      <button
                        type="button"
                        onClick={handleRemoveImage}
                        className="text-xs text-rose-600 hover:underline flex items-center gap-1"
                      >
                        <X className="w-3 h-3" /> Remove Attachment
                      </button>
                    )}
                  </div>

                  <div className="flex flex-col sm:flex-row items-center gap-3">
                    <input
                      type="file"
                      ref={fileInputRef}
                      accept="application/pdf,image/*"
                      onChange={handleImageSelect}
                      className="text-xs text-stone-500 file:mr-2 file:py-1 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-stone-100 file:text-stone-700 hover:file:bg-stone-200 cursor-pointer"
                    />
                    {(receiveModal.invoiceImagePreview || receiveModal.invoiceImageFile) && (
                      <div className="flex items-center gap-2">
                        {receiveModal.invoiceImageFile &&
                        (receiveModal.invoiceImageFile.type === 'application/pdf' ||
                          receiveModal.invoiceImageFile.name.toLowerCase().endsWith('.pdf')) ? (
                          <div className="px-2.5 py-1.5 rounded-lg bg-stone-100 border border-stone-300 flex items-center gap-1.5 text-xs font-mono text-stone-800">
                            <FileText className="w-4 h-4 text-rose-600 shrink-0" />
                            <span className="truncate max-w-[180px]">
                              {receiveModal.invoiceImageFile.name}
                            </span>
                          </div>
                        ) : receiveModal.invoiceImagePreview ? (
                          <img
                            src={receiveModal.invoiceImagePreview}
                            alt="Invoice Preview"
                            className="w-12 h-12 object-cover rounded-lg border border-stone-300"
                          />
                        ) : null}
                        <span className="text-[11px] text-emerald-700 font-medium">
                          Bill file attached
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              ) : receiveModal.invoiceImagePreview ? (
                <div className="p-3 border border-stone-200 rounded-xl flex items-center justify-between text-xs">
                  <span className="font-semibold text-stone-700">Uploaded Original Supplier Bill</span>
                  <a
                    href={receiveModal.invoiceImagePreview}
                    download={receiveModal.po?.billNumber ? `bill_${receiveModal.po.billNumber}` : 'supplier_bill'}
                    className="inline-flex items-center gap-1 text-teal-700 hover:underline font-semibold"
                  >
                    <ExternalLink className="w-3.5 h-3.5" /> Download / View Bill
                  </a>
                </div>
              ) : null}

              {/* Items Inward Verification List with Per-Item Actual GST & Discount */}
              <div className="border border-stone-200 rounded-xl overflow-hidden">
                <div className="p-2.5 sm:px-3.5 bg-stone-50 border-b border-stone-200 flex flex-wrap justify-between items-center gap-2 text-xs">
                  <div>
                    <span className="font-bold text-stone-800 uppercase tracking-wider block">
                      Delivered Items — PO Estimate vs Actual Supplier Invoice
                    </span>
                    <span className="text-stone-500 text-[11px]">
                      {isReadOnlyReceived
                        ? 'Recorded quantities, rates, discounts & GST'
                        : isUsingPoValues
                        ? 'Using PO values — add missing bill items or remove undelivered items if needed'
                        : 'Editing actual supplier invoice values'}
                    </span>
                  </div>

                  {!isReadOnlyReceived && canReceivePo && (
                    <button
                      id="btn-receive-add-item"
                      type="button"
                      onClick={() =>
                        setReceiveModal((prev) => ({
                          ...prev,
                          isAddItemModalOpen: true,
                          validationError: null,
                        }))
                      }
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-indigo-600 hover:bg-indigo-700 text-white shadow-2xs transition-colors shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Add Item
                    </button>
                  )}
                </div>

                <div className="divide-y divide-stone-200 max-h-[380px] overflow-y-auto">
                  {receiveVerificationBreakdown.activeItems.length === 0 ? (
                    <div className="p-6 text-center text-xs text-stone-500 space-y-2">
                      <p className="font-semibold text-stone-700">
                        All items have been removed from this bill verification.
                      </p>
                      <p className="text-[11px]">
                        Restore a removed PO item below or click &quot;+ Add Item&quot; to add an item from the supplier invoice.
                      </p>
                    </div>
                  ) : (
                    receiveVerificationBreakdown.activeItems.map((it) => {
                      const isAdded = Boolean(it.addedDuringBillVerification);
                      const missing = isAdded
                        ? 0
                        : isReadOnlyReceived
                        ? Math.max(0, it.orderedQty - it.newlyReceivedQty)
                        : Math.max(
                            0,
                            it.orderedQty - (it.previouslyReceivedQty + it.newlyReceivedQty)
                          );
                      const actualComputed = receiveVerificationBreakdown.actualLineByRowKey[it.rowKey];
                      const poComputed = receiveVerificationBreakdown.poEstimatedLineByRowKey[it.rowKey];
                      const priceDiff = !isAdded ? it.actualRate - it.estimatedRate : 0;
                      const priceDiffPct =
                        !isAdded && it.estimatedRate > 0 ? (priceDiff / it.estimatedRate) * 100 : 0;
                      const isHiked = !isAdded && priceDiffPct >= priceHikeThreshold;
                      const lineDiff = !isAdded
                        ? Number((actualComputed.finalAmount - poComputed.finalAmount).toFixed(2))
                        : 0;

                      return (
                        <div
                          key={it.rowKey}
                          className={`p-3 space-y-2.5 ${
                            isAdded ? 'bg-indigo-50/35' : 'bg-white'
                          }`}
                        >
                          <div className="grid grid-cols-12 gap-2 items-center text-xs">
                            <div className="col-span-12 sm:col-span-4">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <p className="font-bold text-stone-900">{it.itemName}</p>
                                {isAdded && (
                                  <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-indigo-100 text-indigo-800 border border-indigo-200">
                                    Added During Bill Verification
                                  </span>
                                )}
                                {it.isCustomItem && (
                                  <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-800 border border-amber-200">
                                    {it.createInventoryMaster
                                      ? 'Custom • Inventory Master'
                                      : 'Custom • Bill Only'}
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-2 text-[11px] text-stone-500 mt-0.5 font-mono">
                                {isAdded ? (
                                  <span className="font-sans text-indigo-700 font-medium">
                                    {it.addedReason || 'Not on original PO — billed on invoice'}
                                  </span>
                                ) : (
                                  <>
                                    <span>
                                      PO: {it.orderedQty} {it.unit} @ {currencySymbol}
                                      {it.estimatedRate.toFixed(2)}
                                    </span>
                                    {poComputed.gstEnabled && poComputed.gstPercent > 0 && (
                                      <span className="text-teal-700">
                                        ({poComputed.gstPercent}% GST)
                                      </span>
                                    )}
                                    {!isReadOnlyReceived && it.previouslyReceivedQty > 0 && (
                                      <span className="text-stone-400">
                                        · Prev: {it.previouslyReceivedQty}
                                      </span>
                                    )}
                                  </>
                                )}
                              </div>
                            </div>

                            <div className="col-span-4 sm:col-span-2">
                              <label className="block text-[10px] font-bold uppercase text-teal-800 mb-0.5">
                                Recv Qty ({it.unit})
                              </label>
                              <input
                                type="number"
                                min={0}
                                step="any"
                                disabled={isReadOnlyReceived}
                                value={it.newlyReceivedQty}
                                onChange={(e) =>
                                  updateReceiveItemField(
                                    it.rowKey,
                                    'newlyReceivedQty',
                                    Number(e.target.value)
                                  )
                                }
                                className="w-full px-2 py-1 text-xs border border-stone-300 rounded text-right font-mono font-bold text-teal-800 focus:outline-none focus:border-teal-500 disabled:bg-stone-100"
                              />
                              {missing > 0 && (
                                <span className="block text-[10px] text-amber-700 font-semibold text-right mt-0.5">
                                  Pending: {missing}
                                </span>
                              )}
                            </div>

                            <div className="col-span-4 sm:col-span-3">
                              <label className="block text-[10px] font-bold uppercase text-stone-600 mb-0.5">
                                Actual Rate ({currencySymbol})
                              </label>
                              <input
                                type="number"
                                min={0}
                                step="any"
                                disabled={isReadOnlyReceived}
                                value={it.actualRate}
                                onChange={(e) =>
                                  updateReceiveItemField(
                                    it.rowKey,
                                    'actualRate',
                                    Number(e.target.value)
                                  )
                                }
                                className={`w-full px-2 py-1 text-xs border rounded text-right font-mono font-bold focus:outline-none disabled:bg-stone-100 ${
                                  isHiked
                                    ? 'border-amber-400 bg-amber-50 text-amber-900'
                                    : 'border-stone-300 text-stone-900 focus:border-teal-500'
                                }`}
                              />
                              {priceDiff !== 0 && (
                                <span
                                  className={`block text-[10px] font-mono text-right mt-0.5 ${
                                    priceDiff > 0 ? 'text-rose-600' : 'text-emerald-600'
                                  }`}
                                >
                                  {priceDiff > 0 ? '+' : ''}
                                  {currencySymbol}
                                  {priceDiff.toFixed(2)} ({priceDiffPct.toFixed(1)}%)
                                </span>
                              )}
                            </div>

                            <div
                              className={`${
                                !isReadOnlyReceived && canReceivePo
                                  ? 'col-span-3 sm:col-span-2'
                                  : 'col-span-4 sm:col-span-3'
                              } text-right font-mono`}
                            >
                              <span className="block text-[10px] font-bold uppercase text-stone-500">
                                Actual Final
                              </span>
                              <span className="text-sm font-bold text-stone-900">
                                {currencySymbol}
                                {actualComputed.finalAmount.toFixed(2)}
                              </span>
                              {Math.abs(lineDiff) > 0.01 && (
                                <span
                                  className={`block text-[10px] ${
                                    lineDiff > 0 ? 'text-rose-600' : 'text-emerald-600'
                                  }`}
                                >
                                  vs PO: {lineDiff > 0 ? '+' : ''}
                                  {currencySymbol}
                                  {lineDiff.toFixed(2)}
                                </span>
                              )}
                            </div>

                            {!isReadOnlyReceived && canReceivePo && (
                              <div className="col-span-1 text-right">
                                <button
                                  id={`btn-receive-remove-item-${it.rowKey}`}
                                  type="button"
                                  onClick={() =>
                                    setReceiveModal((prev) => ({
                                      ...prev,
                                      removeConfirmRowKey: it.rowKey,
                                      validationError: null,
                                    }))
                                  }
                                  title="Remove item from supplier bill verification"
                                  aria-label={`Remove ${it.itemName} from bill verification`}
                                  className="p-1.5 rounded-lg text-stone-400 hover:text-rose-600 hover:bg-rose-50 transition-colors"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </div>
                            )}
                          </div>

                          <ItemTaxDiscountControls
                            idPrefix={`receive-item-${it.rowKey}`}
                            currencySymbol={currencySymbol}
                            supplyType={receiveModal.supplyType}
                            disabled={isReadOnlyReceived}
                            values={{
                              discountEnabled: it.discountEnabled,
                              discountType: it.discountType,
                              discountValue: it.discountValue,
                              gstEnabled: it.gstEnabled,
                              gstPercent: it.gstPercent,
                              hsnSac: it.hsnSac,
                            }}
                            computed={actualComputed}
                            onChange={(patch) => updateReceiveItemTaxDiscount(it.rowKey, patch)}
                          />
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Removed from Bill Verification Section (PO items excluded from this supplier bill) */}
              {(receiveVerificationBreakdown.removedItems.length > 0 ||
                receiveModal.removedAddedItems.length > 0) && (
                <div
                  id="receive-removed-items-section"
                  className="border border-rose-200 rounded-xl overflow-hidden bg-rose-50/40"
                >
                  <div className="px-3.5 py-2 bg-rose-100/70 border-b border-rose-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-bold text-rose-950 flex items-center gap-1.5">
                      <Trash2 className="w-3.5 h-3.5 text-rose-700" />
                      Removed from Bill Verification (
                      {receiveVerificationBreakdown.removedItems.length +
                        receiveModal.removedAddedItems.length}
                      )
                    </span>
                    <span className="text-[11px] text-rose-800">
                      Original PO estimate preserved • Received qty = 0 • No stock added
                    </span>
                  </div>

                  <div className="divide-y divide-rose-200/70">
                    {receiveVerificationBreakdown.removedItems.map((rem) => (
                      <div
                        key={`rem_${rem.rowKey}`}
                        className="px-3.5 py-2.5 bg-white/80 flex flex-wrap items-center justify-between gap-2 text-xs"
                      >
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-bold text-stone-800 line-through">
                              {rem.itemName}
                            </span>
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-100 text-rose-800 border border-rose-200">
                              Removed from Bill Verification
                            </span>
                          </div>
                          <p className="text-[11px] text-stone-600 font-mono">
                            PO Ordered: {rem.orderedQty} {rem.unit} · Billed: 0 {rem.unit}
                            {rem.removalReason ? ` · Reason: ${rem.removalReason}` : ''}
                          </p>
                        </div>

                        {!isReadOnlyReceived && canReceivePo && (
                          <button
                            id={`btn-receive-restore-item-${rem.rowKey}`}
                            type="button"
                            onClick={() => handleRestoreRemovedItem(rem.rowKey)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-bold bg-white border border-stone-300 text-stone-700 hover:bg-stone-100 transition-colors shrink-0"
                          >
                            <RotateCcw className="w-3 h-3 text-teal-600" />
                            Restore Item
                          </button>
                        )}
                      </div>
                    ))}
                    {receiveModal.removedAddedItems.map((remAdded, rIdx) => (
                      <div
                        key={`rem_added_${remAdded.itemId}_${rIdx}`}
                        className="px-3.5 py-2.5 bg-white/80 flex flex-wrap items-center justify-between gap-2 text-xs"
                      >
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-bold text-stone-800 line-through">
                              {remAdded.itemName}
                            </span>
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-stone-200 text-stone-700">
                              Removed Verification Addition
                            </span>
                          </div>
                          <p className="text-[11px] text-stone-600 font-mono">
                            Billed: 0 {remAdded.unit}
                            {remAdded.removalReason ? ` · Reason: ${remAdded.removalReason}` : ''}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* BILL RECEIVED FINAL SUMMARY & PO VS ACTUAL RECONCILIATION */}
              <PurchaseTotalsSummaryCard
                title="Bill Received Final Summary"
                subtitle={
                  !hasInvoiceTotalMismatch
                    ? 'Calculated supplier invoice matches printed bill total.'
                    : `Printed bill differs from calculated invoice by ${currencySymbol}${invoiceDifference.toFixed(2)}.`
                }
                finalTotalLabel="Final Supplier Invoice Total"
                totals={receiveActualTotals}
                currencySymbol={currencySymbol}
                editableRoundOff={!isReadOnlyReceived}
                onRoundOffModeChange={(mode) =>
                  setReceiveModal((prev) => {
                    const nextFinal = recomputeReceiveFinalTotal(
                      prev.items,
                      prev.supplyType,
                      mode,
                      prev.manualRoundOff
                    );
                    return {
                      ...prev,
                      roundOffMode: mode,
                      vendorInvoiceTotal: prev.vendorTotalManuallyEdited
                        ? prev.vendorInvoiceTotal
                        : nextFinal,
                    };
                  })
                }
                onManualRoundOffChange={(val) =>
                  setReceiveModal((prev) => {
                    const nextFinal = recomputeReceiveFinalTotal(
                      prev.items,
                      prev.supplyType,
                      prev.roundOffMode,
                      val
                    );
                    return {
                      ...prev,
                      manualRoundOff: val,
                      vendorInvoiceTotal: prev.vendorTotalManuallyEdited
                        ? prev.vendorInvoiceTotal
                        : nextFinal,
                    };
                  })
                }
                extraTopRows={[
                  ...(receiveVerificationBreakdown.addedActiveCount > 0 ||
                  receiveVerificationBreakdown.removedPoCount > 0
                    ? [
                        {
                          label: 'Bill Verification Changes',
                          value: `${receiveVerificationBreakdown.addedActiveCount} Added · ${receiveVerificationBreakdown.removedPoCount} Removed`,
                          tone: 'amber' as const,
                        },
                      ]
                    : []),
                  {
                    label: 'PO Estimated Total',
                    value: `${currencySymbol}${receiveReconciliation.poEstimatedTotal.toLocaleString(
                      'en-IN',
                      { minimumFractionDigits: 2, maximumFractionDigits: 2 }
                    )}`,
                  },
                  {
                    label: 'Difference (Actual Invoice vs PO Estimate)',
                    value: `${
                      receiveReconciliation.poVsActualDifference > 0 ? '+' : ''
                    }${currencySymbol}${receiveReconciliation.poVsActualDifference.toFixed(2)}`,
                    tone:
                      Math.abs(receiveReconciliation.poVsActualDifference) <= 0.01
                        ? 'emerald'
                        : receiveReconciliation.poVsActualDifference > 0
                        ? 'rose'
                        : 'amber',
                  },
                ]}
              />

              {/* Bill Verification Audit History */}
              {receiveModal.auditHistory.length > 0 && (
                <div className="border border-stone-200 rounded-xl overflow-hidden bg-stone-50/70">
                  <div className="px-3.5 py-2 bg-stone-100 border-b border-stone-200 flex items-center justify-between text-[11px] font-bold text-stone-700">
                    <span className="inline-flex items-center gap-1.5">
                      <History className="w-3.5 h-3.5 text-stone-600" />
                      Bill Verification Audit Trail ({receiveModal.auditHistory.length})
                    </span>
                    <span className="text-[10px] text-stone-500">Logged on confirmation</span>
                  </div>
                  <div className="divide-y divide-stone-200/70 max-h-36 overflow-y-auto text-[11px]">
                    {receiveModal.auditHistory.map((entry) => (
                      <div
                        key={entry.id}
                        className="px-3.5 py-2 bg-white flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <span
                            className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-bold mr-1.5 ${
                              entry.action === 'ITEM_ADDED'
                                ? 'bg-indigo-100 text-indigo-800'
                                : entry.action === 'ITEM_REMOVED'
                                ? 'bg-rose-100 text-rose-800'
                                : entry.action === 'ITEM_RESTORED'
                                ? 'bg-teal-100 text-teal-800'
                                : 'bg-amber-100 text-amber-800'
                            }`}
                          >
                            {entry.action.replace('_', ' ')}
                          </span>
                          <strong className="text-stone-900">{entry.itemName}</strong>
                          <span className="text-stone-500 ml-1.5 font-mono">
                            ({entry.originalQty} → {entry.updatedQty} {entry.unit})
                          </span>
                          {entry.reason && (
                            <span className="text-stone-600 block mt-0.5">
                              Reason: {entry.reason}
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] text-stone-500 text-right shrink-0">
                          <span className="block font-semibold text-stone-700">
                            {entry.actorName}
                          </span>
                          <span>{new Date(entry.timestamp).toLocaleString('en-IN')}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Explicit Confirmation Gate when PO vs Actual differs */}
              {!isReadOnlyReceived && hasPoVsActualDifference && (
                <div className="p-3 bg-indigo-50 rounded-xl border border-indigo-200 space-y-1 text-xs">
                  <label className="flex items-start gap-2 cursor-pointer font-semibold text-indigo-950">
                    <input
                      id="receive-confirm-po-diff"
                      type="checkbox"
                      checked={receiveModal.confirmPoDifference}
                      onChange={(e) =>
                        setReceiveModal((prev) => ({
                          ...prev,
                          confirmPoDifference: e.target.checked,
                          validationError: null,
                        }))
                      }
                      className="mt-0.5 rounded text-indigo-600 focus:ring-indigo-500"
                    />
                    <span>
                      I have reviewed the Bill Received Final Summary and confirm saving the actual supplier invoice ({currencySymbol}
                      {receiveActualTotals.finalTotal.toFixed(2)}) which differs from the PO estimate ({currencySymbol}
                      {receiveReconciliation.poEstimatedTotal.toFixed(2)}) by{' '}
                      {receiveReconciliation.poVsActualDifference > 0 ? '+' : ''}
                      {currencySymbol}
                      {receiveReconciliation.poVsActualDifference.toFixed(2)}.
                    </span>
                  </label>
                </div>
              )}

              {/* Warning & Override section for Price Hike */}
              {!isReadOnlyReceived && hasPriceHike && (
                <div className="p-3 bg-amber-50 rounded-xl border border-amber-200 space-y-2">
                  <div className="flex items-center gap-2 text-xs font-bold text-amber-900">
                    <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0" />
                    <span>Safeguard Protection: Vendor Price Hike Exceeds {priceHikeThreshold}%</span>
                  </div>
                  <p className="text-[11px] text-amber-800">
                    The actual invoice rate on{' '}
                    {priceHikedItems.map((h) => h.itemName).join(', ')} is higher than previous purchase / estimated rate. Manager override is required.
                  </p>
                  <textarea
                    required
                    rows={2}
                    placeholder="Enter mandatory reason for approving price hike..."
                    value={receiveModal.overrideReason}
                    onChange={(e) =>
                      setReceiveModal((prev) => ({ ...prev, overrideReason: e.target.value }))
                    }
                    className="w-full p-2 text-xs border border-amber-300 rounded-lg bg-white focus:outline-none focus:border-amber-600"
                  />
                </div>
              )}

              {/* Mismatch confirmation checkbox */}
              {!isReadOnlyReceived && hasInvoiceTotalMismatch && (
                <div className="p-3 bg-rose-50 rounded-xl border border-rose-200 space-y-1 text-xs">
                  <label className="flex items-center gap-2 cursor-pointer font-semibold text-rose-900">
                    <input
                      type="checkbox"
                      checked={receiveModal.confirmDifference}
                      onChange={(e) =>
                        setReceiveModal((prev) => ({
                          ...prev,
                          confirmDifference: e.target.checked,
                          validationError: null,
                        }))
                      }
                      className="rounded text-rose-600 focus:ring-rose-500"
                    />
                    Confirm Invoice Discrepancy of {currencySymbol}
                    {invoiceDifference.toFixed(2)} (Printed Bill {currencySymbol}
                    {receiveModal.vendorInvoiceTotal.toFixed(2)} vs Calculated {currencySymbol}
                    {calculatedInvoiceTotal.toFixed(2)})
                  </label>
                  <p className="text-[10px] text-rose-700 pl-5">
                    Authorized override will be logged in the immutable audit trail.
                  </p>
                </div>
              )}

              {/* Footer Actions */}
              <div className="pt-3 flex justify-end gap-2 border-t border-stone-100">
                <button
                  type="button"
                  onClick={() => setReceiveModal((prev) => ({ ...prev, isOpen: false }))}
                  className="px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-100 rounded-lg"
                >
                  {isReadOnlyReceived ? 'Close' : 'Cancel'}
                </button>
                {!isReadOnlyReceived && (
                  <button
                    type="submit"
                    disabled={receiveModal.isSubmitting}
                    className="px-5 py-2 bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold rounded-lg shadow-xs disabled:opacity-50 transition-colors flex items-center gap-1.5"
                  >
                    <PackageCheck className="w-4 h-4" />
                    {receiveModal.isSubmitting
                      ? 'Validating & Updating Stock...'
                      : 'Confirm Bill Received & Update Stock'}
                  </button>
                )}
              </div>
            </form>

            {/* Stacked Add Item Modal inside Bill Verification */}
            <ReceiveBillAddItemModal
              isOpen={receiveModal.isAddItemModalOpen}
              items={items}
              vendors={vendors}
              poVendorId={receiveModal.po?.vendorId}
              poVendorName={receiveModal.po?.vendorName}
              supplyType={receiveModal.supplyType}
              currencySymbol={currencySymbol}
              existingActiveItemIds={
                new Set(receiveVerificationBreakdown.activeItems.map((i) => i.itemId))
              }
              removedPoItemIds={
                new Set(receiveVerificationBreakdown.removedItems.map((i) => i.itemId))
              }
              actorUid={user?.uid || 'system'}
              actorName={userProfile?.name || user?.displayName || 'Authorized User'}
              onClose={() =>
                setReceiveModal((prev) => ({ ...prev, isAddItemModalOpen: false }))
              }
              onAddItem={handleAddVerificationItem}
            />

            {/* Stacked Delete/Remove Confirmation Modal inside Bill Verification */}
            {(() => {
              const targetRemove = receiveModal.items.find(
                (r) => r.rowKey === receiveModal.removeConfirmRowKey
              );
              return (
                <ReceiveBillRemoveConfirmModal
                  isOpen={Boolean(targetRemove)}
                  itemName={targetRemove?.itemName || ''}
                  unit={targetRemove?.unit || 'Unit'}
                  orderedQty={targetRemove?.orderedQty || 0}
                  newlyReceivedQty={targetRemove?.newlyReceivedQty || 0}
                  isAddedDuringVerification={Boolean(targetRemove?.addedDuringBillVerification)}
                  onClose={() =>
                    setReceiveModal((prev) => ({ ...prev, removeConfirmRowKey: null }))
                  }
                  onConfirm={handleConfirmRemoveItem}
                />
              );
            })()}

            {/* Stacked AI Supplier Bill Scanner inside PO Receive Modal */}
            <AiInvoiceScannerModal
              isOpen={receiveModal.isAiScannerOpen}
              mode="PO_RECEIVE"
              restaurantId={activeRestaurantId || ''}
              currencySymbol={currencySymbol}
              vendors={vendors}
              items={items}
              purchases={purchases}
              purchaseOrder={receiveModal.po}
              defaultDateKey={
                receiveModal.billDate ||
                getLocalDateKey(new Date(), activeRestaurant?.timezone)
              }
              onClose={() =>
                setReceiveModal((prev) => ({ ...prev, isAiScannerOpen: false }))
              }
              onApply={handleApplyAiScanToReceiveModal}
              onAttachFileOnly={(file, previewUrl) =>
                setReceiveModal((prev) => ({
                  ...prev,
                  invoiceImageFile: file,
                  invoiceImagePreview: previewUrl,
                }))
              }
            />
          </Modal>
        );
      })()}

      {/* ------------------------------------------------------------------- */}
      {/* MODAL 5: EDIT DRAFT PURCHASE ORDER (WITH GST & DISCOUNT)            */}
      {/* ------------------------------------------------------------------- */}
      <Modal
        isOpen={editPoModal.isOpen}
        onClose={() =>
          setEditPoModal({
            isOpen: false,
            po: null,
            supplyType: 'INTRA_STATE',
            roundOffMode: 'AUTO',
            manualRoundOff: 0,
            items: [],
            isSaving: false,
            error: null,
          })
        }
        title={`Edit Purchase Order ${editPoModal.po?.poNumber || ''}`}
        subtitle={`Supplier: ${editPoModal.po?.vendorName || ''} · Item-wise GST & Discount Estimate`}
        maxWidth="3xl"
      >
        <form onSubmit={handleSaveEditPo} className="space-y-4">
          {editPoModal.error && (
            <div className="p-3 bg-rose-50 border border-rose-200 text-xs text-rose-800 rounded-lg flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{editPoModal.error}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-bold text-stone-700">GST Supply Type</span>
            <SupplyTypeSelector
              value={editPoModal.supplyType}
              onChange={(nextSupply) =>
                setEditPoModal((prev) => ({ ...prev, supplyType: nextSupply }))
              }
              compact
              idPrefix="edit-po-supply"
            />
          </div>

          <div className="border border-stone-200 rounded-xl overflow-hidden divide-y divide-stone-200 max-h-[380px] overflow-y-auto">
            {editPoModal.items.map((row, idx) => {
              const rowComputed = computePurchaseLineTaxDiscount({
                quantity: Number(row.orderedQty) || 0,
                rate: Number(row.estimatedRate) || 0,
                supplyType: editPoModal.supplyType,
                discountEnabled: row.discountEnabled,
                discountType: row.discountType,
                discountValue: row.discountValue,
                gstEnabled: row.gstEnabled,
                gstPercent: row.gstPercent,
                hsnSac: row.hsnSac,
              });
              return (
                <div key={`${row.itemId}-${idx}`} className="p-3 space-y-2 bg-white">
                  <div className="grid grid-cols-12 gap-2 items-center text-xs">
                    <div className="col-span-12 sm:col-span-4 font-bold text-stone-900">
                      {row.itemName}{' '}
                      <span className="text-[11px] font-normal text-stone-500">({row.unit})</span>
                    </div>
                    <div className="col-span-4 sm:col-span-2">
                      <label className="block text-[10px] font-bold uppercase text-stone-500 mb-0.5">
                        Qty
                      </label>
                      <input
                        type="number"
                        min={0.01}
                        step="any"
                        required
                        value={row.orderedQty}
                        onChange={(e) => {
                          const val = Math.max(0, Number(e.target.value) || 0);
                          setEditPoModal((prev) => ({
                            ...prev,
                            items: prev.items.map((it, i) =>
                              i === idx ? { ...it, orderedQty: val } : it
                            ),
                          }));
                        }}
                        className="w-full px-2 py-1 text-xs border border-stone-300 rounded text-right font-mono font-bold"
                      />
                    </div>
                    <div className="col-span-4 sm:col-span-3">
                      <label className="block text-[10px] font-bold uppercase text-stone-500 mb-0.5">
                        Est. Rate ({currencySymbol})
                      </label>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        value={row.estimatedRate}
                        onChange={(e) => {
                          const val = Math.max(0, Number(e.target.value) || 0);
                          setEditPoModal((prev) => ({
                            ...prev,
                            items: prev.items.map((it, i) =>
                              i === idx ? { ...it, estimatedRate: val } : it
                            ),
                          }));
                        }}
                        className="w-full px-2 py-1 text-xs border border-stone-300 rounded text-right font-mono font-bold"
                      />
                    </div>
                    <div className="col-span-3 sm:col-span-2 text-right font-mono">
                      <span className="block text-[10px] font-bold uppercase text-stone-500">
                        Est. Final
                      </span>
                      <span className="font-bold text-stone-900">
                        {currencySymbol}
                        {rowComputed.finalAmount.toFixed(2)}
                      </span>
                    </div>
                    <div className="col-span-1 text-right">
                      <button
                        type="button"
                        disabled={editPoModal.items.length <= 1}
                        onClick={() =>
                          setEditPoModal((prev) => ({
                            ...prev,
                            items: prev.items.filter((_, i) => i !== idx),
                          }))
                        }
                        className="p-1 text-stone-400 hover:text-rose-600 disabled:opacity-30"
                        title="Remove item"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <ItemTaxDiscountControls
                    idPrefix={`edit-po-${row.itemId}-${idx}`}
                    currencySymbol={currencySymbol}
                    supplyType={editPoModal.supplyType}
                    values={{
                      discountEnabled: row.discountEnabled,
                      discountType: row.discountType,
                      discountValue: row.discountValue,
                      gstEnabled: row.gstEnabled,
                      gstPercent: row.gstPercent,
                      hsnSac: row.hsnSac,
                    }}
                    computed={rowComputed}
                    onChange={(patch) =>
                      setEditPoModal((prev) => ({
                        ...prev,
                        items: prev.items.map((it, i) =>
                          i === idx ? { ...it, ...patch } : it
                        ),
                      }))
                    }
                  />
                </div>
              );
            })}
          </div>

          {(() => {
            const editLines = editPoModal.items.map((row) =>
              computePurchaseLineTaxDiscount({
                quantity: Number(row.orderedQty) || 0,
                rate: Number(row.estimatedRate) || 0,
                supplyType: editPoModal.supplyType,
                discountEnabled: row.discountEnabled,
                discountType: row.discountType,
                discountValue: row.discountValue,
                gstEnabled: row.gstEnabled,
                gstPercent: row.gstPercent,
                hsnSac: row.hsnSac,
              })
            );
            const editTotals = computePurchaseDocumentTotals(editLines, {
              supplyType: editPoModal.supplyType,
              roundOffMode: editPoModal.roundOffMode,
              manualRoundOff: editPoModal.manualRoundOff,
            });
            return (
              <PurchaseTotalsSummaryCard
                title="Estimated PO Summary"
                finalTotalLabel="Estimated PO Amount"
                totals={editTotals}
                currencySymbol={currencySymbol}
                editableRoundOff
                onRoundOffModeChange={(mode) =>
                  setEditPoModal((prev) => ({ ...prev, roundOffMode: mode }))
                }
                onManualRoundOffChange={(val) =>
                  setEditPoModal((prev) => ({ ...prev, manualRoundOff: val }))
                }
              />
            );
          })()}

          <div className="pt-2 flex justify-end gap-2 border-t border-stone-100">
            <button
              type="button"
              onClick={() =>
                setEditPoModal({
                  isOpen: false,
                  po: null,
                  supplyType: 'INTRA_STATE',
                  roundOffMode: 'AUTO',
                  manualRoundOff: 0,
                  items: [],
                  isSaving: false,
                  error: null,
                })
              }
              className="px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-100 rounded-lg"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={editPoModal.isSaving}
              className="px-5 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold rounded-lg shadow-xs disabled:opacity-50"
            >
              {editPoModal.isSaving ? 'Saving...' : 'Save Purchase Order'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
