import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Eye,
  EyeOff,
  FileText,
  Image as ImageIcon,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  GstSupplyType,
  Item,
  Purchase,
  PurchaseOrder,
  PurchaseStockTreatment,
  Vendor,
} from '../../types';
import { Modal } from '../common/Modal';
import { InwardItemSearchSelector } from './InwardItemSearchSelector';
import {
  ItemTaxDiscountControls,
  SupplyTypeSelector,
  type ItemTaxDiscountControlValues,
} from '../purchaseOrders/ItemTaxDiscountEditor';
import {
  computePurchaseDocumentTotals,
  computePurchaseLineTaxDiscount,
  roundCurrency,
  type DiscountType,
  type RoundOffMode,
} from '../../utils/purchaseTaxDiscount';
import {
  AiInvoiceConfidenceLevel,
  AiScannedInvoice,
  PoInvoiceMatchCategory,
  distributeOverallDiscountAcrossLines,
  findBestMatchingInventoryItem,
  findBestMatchingVendor,
  findDuplicatePurchaseBill,
  matchScannedInvoiceToPo,
} from '../../utils/invoiceScannerUtils';
import { COMMON_INWARD_UNITS } from '../../utils/billRecords';
import { getAllActiveInventoryItems } from '../../utils/inwardItemSearch';
import {
  InvoicePageJobState,
  InvoiceScanMode,
  InvoiceScanProgress,
  PreparedInvoiceFile,
  formatFileSizeHuman,
  prepareInvoiceFileForAiScan,
  retryFailedInvoicePages,
  scanPurchaseInvoiceWithAi,
} from '../../services/invoiceScannerService';

export interface AiEditableDraftRow {
  rowKey: string;
  itemName: string;
  isCustomItem: boolean;
  inventoryItemId: string;
  stockTreatment: PurchaseStockTreatment;
  unit: string;
  hsnSac: string;
  quantity: number;
  rate: number;
  discountEnabled: boolean;
  discountType: DiscountType;
  discountValue: number;
  gstEnabled: boolean;
  gstPercent: number;
  confidence: AiInvoiceConfidenceLevel;
  uncertainFields: string[];
  // PO-specific match fields
  poMatchCategory?: PoInvoiceMatchCategory;
  matchedPoItemIndex?: number | null;
  matchedPoItemId?: string | null;
  matchedPoItemName?: string | null;
  poOrderedQty?: number;
  poRemainingQty?: number;
  poEstimatedRate?: number;
  poGstPercent?: number;
  mismatchReasons?: string[];
}

export interface AiInvoiceApplyPayload {
  vendorId: string;
  vendorName: string;
  extractedVendorName: string;
  extractedVendorGstin: string;
  invoiceNumber: string;
  invoiceDate: string;
  supplyType: GstSupplyType;
  overallDiscountAmount: number;
  roundOffMode: RoundOffMode;
  manualRoundOff: number;
  printedGrandTotal: number;
  attachedFile: File | null;
  attachedPreviewUrl: string | null;
  attachedFileName: string;
  attachedMimeType: string;
  aiConfidence: AiInvoiceConfidenceLevel;
  items: AiEditableDraftRow[];
}

interface AiInvoiceScannerModalProps {
  isOpen: boolean;
  mode: InvoiceScanMode;
  restaurantId: string;
  currencySymbol: string;
  vendors: Vendor[];
  items: Item[];
  purchases: Purchase[];
  purchaseOrder?: PurchaseOrder | null;
  defaultDateKey: string;
  onClose: () => void;
  onApply: (payload: AiInvoiceApplyPayload) => void;
  onAttachFileOnly?: (file: File, previewUrl: string) => void;
}

type ModalStep = 'PICK_SOURCE' | 'SCANNING' | 'REVIEW' | 'ERROR';

function ConfidenceBadge({ level }: { level: AiInvoiceConfidenceLevel }) {
  if (level === 'HIGH') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
        <CheckCircle2 className="w-3 h-3 text-emerald-600" />
        High Confidence
      </span>
    );
  }
  if (level === 'MEDIUM') {
    return (
      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-300">
        <AlertTriangle className="w-3 h-3 text-amber-600" />
        Verify Fields
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-50 text-rose-800 border border-rose-300">
      <ShieldAlert className="w-3 h-3 text-rose-600" />
      Low Confidence
    </span>
  );
}

export const AiInvoiceScannerModal: React.FC<AiInvoiceScannerModalProps> = ({
  isOpen,
  mode,
  restaurantId,
  currencySymbol,
  vendors,
  items,
  purchases,
  purchaseOrder = null,
  defaultDateKey,
  onClose,
  onApply,
  onAttachFileOnly,
}) => {
  const activeItems = useMemo(() => getAllActiveInventoryItems(items), [items]);
  const itemsById = useMemo(() => {
    const map = new Map<string, Item>();
    items.forEach((it) => map.set(it.id, it));
    return map;
  }, [items]);

  const pdfInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const liveVideoRef = useRef<HTMLVideoElement | null>(null);
  const liveStreamRef = useRef<MediaStream | null>(null);
  const previewUrlsRef = useRef<string[]>([]);
  const scanAbortRef = useRef<AbortController | null>(null);

  const [step, setStep] = useState<ModalStep>('PICK_SOURCE');
  const [lastSelectedFile, setLastSelectedFile] = useState<File | null>(null);
  const [lastSelectedPreviewUrl, setLastSelectedPreviewUrl] = useState<string | null>(null);
  const [preparedFile, setPreparedFile] = useState<PreparedInvoiceFile | null>(null);
  const [scanProgress, setScanProgress] = useState<InvoiceScanProgress | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanErrorCode, setScanErrorCode] = useState<string | null>(null);
  const [rawScanned, setRawScanned] = useState<AiScannedInvoice | null>(null);
  const [partialScanned, setPartialScanned] = useState<AiScannedInvoice | null>(null);
  const [pageJobs, setPageJobs] = useState<InvoicePageJobState[]>([]);
  const [failedPageNumbers, setFailedPageNumbers] = useState<number[]>([]);
  const [scanElapsedMs, setScanElapsedMs] = useState<number | null>(null);
  const [scanSourceSummary, setScanSourceSummary] = useState<string | null>(null);
  const [isRetryingPages, setIsRetryingPages] = useState<boolean>(false);
  const [showDocPreview, setShowDocPreview] = useState<boolean>(false);

  // Live browser camera fallback state
  const [isLiveCameraOpen, setIsLiveCameraOpen] = useState(false);
  const [liveCameraError, setLiveCameraError] = useState<string | null>(null);

  // Editable invoice state
  const [selectedVendorId, setSelectedVendorId] = useState<string>('');
  const [invoiceNumber, setInvoiceNumber] = useState<string>('');
  const [invoiceDate, setInvoiceDate] = useState<string>(defaultDateKey);
  const [supplyType, setSupplyType] = useState<GstSupplyType>('INTRA_STATE');
  const [overallDiscountAmount, setOverallDiscountAmount] = useState<number>(0);
  const [distributeOverallDiscount, setDistributeOverallDiscount] = useState<boolean>(true);
  const [manualRoundOff, setManualRoundOff] = useState<number>(0);
  const [printedGrandTotal, setPrintedGrandTotal] = useState<number>(0);
  const [draftRows, setDraftRows] = useState<AiEditableDraftRow[]>([]);
  const [poCategoryFilter, setPoCategoryFilter] = useState<'ALL' | PoInvoiceMatchCategory>('ALL');
  const [unbilledPoItems, setUnbilledPoItems] = useState<
    Array<{ itemName: string; remainingQty: number; unit: string }>
  >([]);

  const stopLiveCamera = useCallback(() => {
    if (liveStreamRef.current) {
      liveStreamRef.current.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // ignore
        }
      });
      liveStreamRef.current = null;
    }
    if (liveVideoRef.current) {
      liveVideoRef.current.srcObject = null;
    }
    setIsLiveCameraOpen(false);
    setLiveCameraError(null);
  }, []);

  const resetModalState = useCallback(() => {
    if (scanAbortRef.current) {
      scanAbortRef.current.abort();
      scanAbortRef.current = null;
    }
    stopLiveCamera();
    setStep('PICK_SOURCE');
    setLastSelectedFile(null);
    setLastSelectedPreviewUrl(null);
    setPreparedFile(null);
    setScanProgress(null);
    setScanError(null);
    setScanErrorCode(null);
    setRawScanned(null);
    setPartialScanned(null);
    setPageJobs([]);
    setFailedPageNumbers([]);
    setScanElapsedMs(null);
    setScanSourceSummary(null);
    setIsRetryingPages(false);
    setShowDocPreview(false);
    setSelectedVendorId(purchaseOrder?.vendorId || vendors[0]?.id || '');
    setInvoiceNumber('');
    setInvoiceDate(defaultDateKey);
    setSupplyType('INTRA_STATE');
    setOverallDiscountAmount(0);
    setDistributeOverallDiscount(true);
    setManualRoundOff(0);
    setPrintedGrandTotal(0);
    setDraftRows([]);
    setPoCategoryFilter('ALL');
    setUnbilledPoItems([]);
  }, [stopLiveCamera, purchaseOrder?.vendorId, vendors, defaultDateKey]);

  const startRescanPickSource = useCallback(() => {
    if (scanAbortRef.current) {
      scanAbortRef.current.abort();
      scanAbortRef.current = null;
    }
    stopLiveCamera();
    setScanProgress(null);
    setScanError(null);
    setScanErrorCode(null);
    setStep('PICK_SOURCE');
  }, [stopLiveCamera]);

  useEffect(() => {
    if (isOpen) {
      resetModalState();
    } else {
      if (scanAbortRef.current) {
        scanAbortRef.current.abort();
        scanAbortRef.current = null;
      }
      stopLiveCamera();
    }
  }, [isOpen, resetModalState, stopLiveCamera]);

  useEffect(() => {
    return () => {
      if (scanAbortRef.current) {
        scanAbortRef.current.abort();
        scanAbortRef.current = null;
      }
      stopLiveCamera();
      previewUrlsRef.current.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      });
      previewUrlsRef.current = [];
    };
  }, [stopLiveCamera]);

  const populateEditableReview = useCallback(
    (scanned: AiScannedInvoice) => {
      setRawScanned(scanned);
      setInvoiceNumber(scanned.invoiceNumber || '');
      setInvoiceDate(scanned.invoiceDate || defaultDateKey);
      setSupplyType(scanned.supplyType);
      setOverallDiscountAmount(scanned.overallDiscountAmount || 0);
      setDistributeOverallDiscount((scanned.overallDiscountAmount || 0) > 0);
      setManualRoundOff(scanned.roundOff || 0);
      setPrintedGrandTotal(scanned.grandTotal || 0);

      if (mode === 'PO_RECEIVE' && purchaseOrder) {
        setSelectedVendorId(purchaseOrder.vendorId || '');
        const matchSummary = matchScannedInvoiceToPo(scanned, purchaseOrder, activeItems);
        setUnbilledPoItems(
          matchSummary.unbilledPoItems.map((u) => ({
            itemName: u.itemName,
            remainingQty: u.remainingQty,
            unit: u.unit,
          }))
        );

        const rows: AiEditableDraftRow[] = matchSummary.results.map((res, idx) => {
          const invLine = res.invoiceItem;
          const mappedInv = res.suggestedInventoryItem;
          return {
            rowKey: `ai_po_${idx}_${Date.now()}`,
            itemName: invLine.itemName,
            isCustomItem: res.category === 'ADDITIONAL' && !mappedInv,
            inventoryItemId: res.matchedPoItemId || mappedInv?.id || '',
            stockTreatment:
              res.category === 'ADDITIONAL' && !mappedInv ? 'BILL_RECORD_ONLY' : 'ADD_TO_INVENTORY',
            unit: mappedInv?.unit || invLine.unit || 'Unit',
            hsnSac: invLine.hsnSac || res.poHsnSac || '',
            quantity: invLine.quantity,
            rate: invLine.rate,
            discountEnabled: invLine.discountEnabled,
            discountType: invLine.discountType,
            discountValue: invLine.discountValue,
            gstEnabled: invLine.gstEnabled,
            gstPercent: invLine.gstPercent,
            confidence: invLine.confidence,
            uncertainFields: invLine.uncertainFields,
            poMatchCategory: res.category,
            matchedPoItemIndex: res.matchedPoItemIndex,
            matchedPoItemId: res.matchedPoItemId,
            matchedPoItemName: res.matchedPoItemName,
            poOrderedQty: res.poOrderedQty,
            poRemainingQty: res.poRemainingQty,
            poEstimatedRate: res.poEstimatedRate,
            poGstPercent: res.poGstPercent,
            mismatchReasons: res.mismatchReasons,
          };
        });
        setDraftRows(rows);
      } else {
        const vendorMatch = findBestMatchingVendor(
          scanned.vendorName,
          scanned.vendorGstin,
          vendors
        );
        setSelectedVendorId(vendorMatch.vendor?.id || vendors[0]?.id || '');

        const rows: AiEditableDraftRow[] = scanned.items.map((invLine, idx) => {
          const invMatch = findBestMatchingInventoryItem(
            invLine.itemName,
            invLine.hsnSac,
            activeItems,
            0.52
          );
          return {
            rowKey: `ai_inw_${idx}_${Date.now()}`,
            itemName: invLine.itemName,
            isCustomItem: !invMatch.item,
            inventoryItemId: invMatch.item?.id || '',
            stockTreatment: invMatch.item ? 'ADD_TO_INVENTORY' : 'BILL_RECORD_ONLY',
            unit: invMatch.item?.unit || invLine.unit || 'Pcs',
            hsnSac: invLine.hsnSac || '',
            quantity: invLine.quantity,
            rate: invLine.rate,
            discountEnabled: invLine.discountEnabled,
            discountType: invLine.discountType,
            discountValue: invLine.discountValue,
            gstEnabled: invLine.gstEnabled,
            gstPercent: invLine.gstPercent,
            confidence: invLine.confidence,
            uncertainFields: invLine.uncertainFields,
          };
        });
        setDraftRows(rows);
      }
      setStep('REVIEW');
    },
    [mode, purchaseOrder, activeItems, vendors, defaultDateKey]
  );

  const handleProcessSelectedFile = useCallback(
    async (file: File) => {
      if (scanAbortRef.current) {
        scanAbortRef.current.abort();
      }
      const controller = new AbortController();
      scanAbortRef.current = controller;

      stopLiveCamera();
      setScanError(null);
      setScanErrorCode(null);
      setPartialScanned(null);
      setPageJobs([]);
      setFailedPageNumbers([]);
      setScanElapsedMs(null);
      setScanSourceSummary(null);
      setIsRetryingPages(false);
      setLastSelectedFile(file);
      if (preparedFile?.originalFile !== file) {
        setPreparedFile(null);
        const rawPreviewUrl = URL.createObjectURL(file);
        previewUrlsRef.current.push(rawPreviewUrl);
        setLastSelectedPreviewUrl(rawPreviewUrl);
      }
      setScanProgress({
        phase: 'PREPARING',
        percent: 8,
        totalBytes: file.size,
        statusText: `Preparing ${file.name || 'invoice file'} (${formatFileSizeHuman(file.size)})...`,
      });
      setStep('SCANNING');

      try {
        const prepared =
          preparedFile && preparedFile.originalFile === file
            ? preparedFile
            : await prepareInvoiceFileForAiScan(file, (prog) => {
                if (!controller.signal.aborted) setScanProgress(prog);
              });
        if (controller.signal.aborted) return;

        if (!previewUrlsRef.current.includes(prepared.previewUrl)) {
          previewUrlsRef.current.push(prepared.previewUrl);
        }
        setPreparedFile(prepared);

        const result = await scanPurchaseInvoiceWithAi({
          restaurantId,
          prepared,
          mode,
          expectedVendorName: purchaseOrder?.vendorName,
          poNumber: purchaseOrder?.poNumber,
          signal: controller.signal,
          onProgress: (prog) => {
            if (!controller.signal.aborted) setScanProgress(prog);
          },
          onPartialInvoice: (mergedSoFar, latestJobs) => {
            if (controller.signal.aborted) return;
            setPartialScanned(mergedSoFar);
            setPageJobs([...latestJobs]);
          },
        });

        if (controller.signal.aborted) return;
        scanAbortRef.current = null;
        setScanProgress(null);
        setPageJobs(result.pageJobs || []);
        setFailedPageNumbers(result.failedPageNumbers || []);
        setScanElapsedMs(result.elapsedMs ?? null);
        if (result.textPagesCount || result.ocrPagesCount) {
          const t = result.textPagesCount || 0;
          const o = result.ocrPagesCount || 0;
          setScanSourceSummary(
            o === 0
              ? `${t} text ${t === 1 ? 'page' : 'pages'}`
              : t === 0
                ? `${o} OCR ${o === 1 ? 'page' : 'pages'}`
                : `${t} text + ${o} OCR`
          );
        } else {
          setScanSourceSummary(null);
        }
        setPartialScanned(null);
        populateEditableReview(result.invoice);
      } catch (err: any) {
        if (err?.name === 'AbortError' || controller.signal.aborted) {
          return;
        }
        scanAbortRef.current = null;
        setScanProgress(null);
        console.error('AI invoice scan failed:', err);
        setScanErrorCode(err?.code ? String(err.code) : null);
        setScanError(
          err?.message ||
            'Could not extract invoice details automatically. You can retry, pick a clearer file, or enter details manually.'
        );
        setStep('ERROR');
      }
    },
    [stopLiveCamera, preparedFile, restaurantId, mode, purchaseOrder, populateEditableReview]
  );

  const handleRetryFailedPages = useCallback(async () => {
    if (!preparedFile || pageJobs.length === 0) return;
    if (scanAbortRef.current) {
      scanAbortRef.current.abort();
    }
    const controller = new AbortController();
    scanAbortRef.current = controller;

    setIsRetryingPages(true);
    setScanError(null);
    setScanErrorCode(null);
    setScanProgress({
      phase: 'EXTRACTING',
      percent: 25,
      totalPages: pageJobs.length,
      completedPages: pageJobs.filter((j) => j.status === 'DONE').length,
      extractedItemCount: pageJobs.reduce((s, j) => s + j.itemCount, 0),
      statusText: `Retrying ${failedPageNumbers.length} failed ${failedPageNumbers.length === 1 ? 'page' : 'pages'} only...`,
    });
    setStep('SCANNING');

    try {
      const result = await retryFailedInvoicePages({
        restaurantId,
        prepared: preparedFile,
        pageJobs,
        mode,
        expectedVendorName: purchaseOrder?.vendorName,
        poNumber: purchaseOrder?.poNumber,
        signal: controller.signal,
        onProgress: (prog) => {
          if (!controller.signal.aborted) setScanProgress(prog);
        },
        onPartialInvoice: (mergedSoFar, latestJobs) => {
          if (controller.signal.aborted) return;
          setPartialScanned(mergedSoFar);
          setPageJobs([...latestJobs]);
        },
      });
      if (controller.signal.aborted) return;
      scanAbortRef.current = null;
      setScanProgress(null);
      setIsRetryingPages(false);
      setPageJobs(result.pageJobs || []);
      setFailedPageNumbers(result.failedPageNumbers || []);
      if (typeof result.elapsedMs === 'number') {
        setScanElapsedMs((prev) => (prev || 0) + result.elapsedMs!);
      }
      setPartialScanned(null);
      populateEditableReview(result.invoice);
    } catch (err: any) {
      if (err?.name === 'AbortError' || controller.signal.aborted) return;
      scanAbortRef.current = null;
      setScanProgress(null);
      setIsRetryingPages(false);
      // Keep previously extracted rows intact in REVIEW if any exist
      if (rawScanned && draftRows.length > 0) {
        setStep('REVIEW');
      } else {
        setScanErrorCode(err?.code ? String(err.code) : null);
        setScanError(err?.message || 'Could not retry failed pages. Please try again.');
        setStep('ERROR');
      }
    }
  }, [
    preparedFile,
    pageJobs,
    failedPageNumbers.length,
    restaurantId,
    mode,
    purchaseOrder,
    populateEditableReview,
    rawScanned,
    draftRows.length,
  ]);

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    handleProcessSelectedFile(file);
  };

  const handleStartLiveCamera = async () => {
    setLiveCameraError(null);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      cameraInputRef.current?.click();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });
      liveStreamRef.current = stream;
      setIsLiveCameraOpen(true);
      requestAnimationFrame(() => {
        if (liveVideoRef.current) {
          liveVideoRef.current.srcObject = stream;
          liveVideoRef.current.play().catch(() => {});
        }
      });
    } catch (err: any) {
      setLiveCameraError(
        err?.name === 'NotAllowedError'
          ? 'Camera permission denied. Use "Take Photo (Device Camera)" or upload from gallery.'
          : 'Live camera unavailable. Use "Take Photo (Device Camera)" or upload an invoice photo.'
      );
    }
  };

  const handleCaptureLiveFrame = () => {
    const video = liveVideoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const captured = new File([blob], `invoice_capture_${Date.now()}.jpg`, {
          type: 'image/jpeg',
        });
        stopLiveCamera();
        handleProcessSelectedFile(captured);
      },
      'image/jpeg',
      0.9
    );
  };

  // Compute live preview lines (with optional overall discount distribution)
  const effectiveRowsForTotal = useMemo(() => {
    if (distributeOverallDiscount && overallDiscountAmount > 0 && draftRows.length > 0) {
      return distributeOverallDiscountAcrossLines(draftRows, overallDiscountAmount);
    }
    return draftRows;
  }, [draftRows, distributeOverallDiscount, overallDiscountAmount]);

  const computedLineCalcs = useMemo(
    () =>
      effectiveRowsForTotal.map((r) =>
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
    [effectiveRowsForTotal, supplyType]
  );

  const liveDocTotals = useMemo(
    () =>
      computePurchaseDocumentTotals(computedLineCalcs, {
        supplyType,
        roundOffMode: Math.abs(manualRoundOff) > 0.0001 ? 'MANUAL' : 'AUTO',
        manualRoundOff,
      }),
    [computedLineCalcs, supplyType, manualRoundOff]
  );

  const selectedVendorObj = useMemo(
    () => vendors.find((v) => v.id === selectedVendorId) || null,
    [vendors, selectedVendorId]
  );

  const duplicateCheck = useMemo(
    () =>
      findDuplicatePurchaseBill({
        billNumber: invoiceNumber,
        vendorId: selectedVendorId || purchaseOrder?.vendorId,
        vendorName:
          selectedVendorObj?.name || purchaseOrder?.vendorName || rawScanned?.vendorName || '',
        purchases,
      }),
    [
      invoiceNumber,
      selectedVendorId,
      purchaseOrder?.vendorId,
      purchaseOrder?.vendorName,
      selectedVendorObj?.name,
      rawScanned?.vendorName,
      purchases,
    ]
  );

  const poCounts = useMemo(() => {
    let matched = 0;
    let mismatched = 0;
    let additional = 0;
    draftRows.forEach((r) => {
      if (r.poMatchCategory === 'MATCHED') matched += 1;
      else if (r.poMatchCategory === 'MISMATCHED') mismatched += 1;
      else additional += 1;
    });
    return { matched, mismatched, additional };
  }, [draftRows]);

  const visibleRowsWithIndex = useMemo(
    () =>
      draftRows
        .map((row, idx) => ({ row, idx }))
        .filter(({ row }) =>
          mode !== 'PO_RECEIVE' || poCategoryFilter === 'ALL'
            ? true
            : row.poMatchCategory === poCategoryFilter
        ),
    [draftRows, mode, poCategoryFilter]
  );

  const duplicateInventoryIds = useMemo(() => {
    const counts = new Map<string, number>();
    draftRows.forEach((r) => {
      if (!r.isCustomItem && r.inventoryItemId) {
        counts.set(r.inventoryItemId, (counts.get(r.inventoryItemId) || 0) + 1);
      }
    });
    const set = new Set<string>();
    counts.forEach((c, id) => {
      if (c > 1) set.add(id);
    });
    return set;
  }, [draftRows]);

  const updateDraftRow = (rowKey: string, patch: Partial<AiEditableDraftRow>) => {
    setDraftRows((prev) =>
      prev.map((row) => (row.rowKey === rowKey ? { ...row, ...patch } : row))
    );
  };

  const updateDraftRowTaxDiscount = (
    rowKey: string,
    patch: Partial<ItemTaxDiscountControlValues>
  ) => {
    setDraftRows((prev) =>
      prev.map((row) => (row.rowKey === rowKey ? { ...row, ...patch } : row))
    );
  };

  const handleSelectInventoryForRow = (rowKey: string, selected: Item | null) => {
    setDraftRows((prev) =>
      prev.map((row) => {
        if (row.rowKey !== rowKey) return row;
        if (!selected) {
          return { ...row, inventoryItemId: '' };
        }
        return {
          ...row,
          isCustomItem: false,
          inventoryItemId: selected.id,
          itemName: selected.name,
          unit: selected.unit,
          stockTreatment: 'ADD_TO_INVENTORY',
        };
      })
    );
  };

  const handleAddBlankDraftRow = () => {
    setDraftRows((prev) => [
      ...prev,
      {
        rowKey: `ai_manual_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        itemName: '',
        isCustomItem: true,
        inventoryItemId: '',
        stockTreatment: 'BILL_RECORD_ONLY',
        unit: 'Pcs',
        hsnSac: '',
        quantity: 1,
        rate: 0,
        discountEnabled: false,
        discountType: 'PERCENT',
        discountValue: 0,
        gstEnabled: false,
        gstPercent: 0,
        confidence: 'HIGH',
        uncertainFields: [],
        poMatchCategory: mode === 'PO_RECEIVE' ? 'ADDITIONAL' : undefined,
      },
    ]);
  };

  const handleRemoveDraftRow = (rowKey: string) => {
    setDraftRows((prev) => prev.filter((r) => r.rowKey !== rowKey));
  };

  const handleApplyScannedInvoice = () => {
    if (draftRows.length === 0 || duplicateCheck.isDuplicate) return;

    const finalRows = effectiveRowsForTotal.map((r) => ({
      ...r,
      itemName: r.isCustomItem
        ? r.itemName.trim()
        : itemsById.get(r.inventoryItemId)?.name || r.itemName.trim(),
    }));

    const resolvedVendorName =
      selectedVendorObj?.name || purchaseOrder?.vendorName || rawScanned?.vendorName || 'Vendor';

    onApply({
      vendorId: selectedVendorId || purchaseOrder?.vendorId || '',
      vendorName: resolvedVendorName,
      extractedVendorName: rawScanned?.vendorName || '',
      extractedVendorGstin: rawScanned?.vendorGstin || '',
      invoiceNumber: invoiceNumber.trim(),
      invoiceDate: invoiceDate || defaultDateKey,
      supplyType,
      overallDiscountAmount: distributeOverallDiscount ? roundCurrency(overallDiscountAmount) : 0,
      roundOffMode: Math.abs(manualRoundOff) > 0.0001 ? 'MANUAL' : 'AUTO',
      manualRoundOff: roundCurrency(manualRoundOff),
      printedGrandTotal: roundCurrency(printedGrandTotal || liveDocTotals.finalTotal),
      attachedFile: preparedFile?.uploadFile || null,
      attachedPreviewUrl: preparedFile?.previewUrl || null,
      attachedFileName: preparedFile?.fileName || '',
      attachedMimeType: preparedFile?.mimeType || '',
      aiConfidence: rawScanned?.overallConfidence || 'MEDIUM',
      items: finalRows,
    });
  };

  const printedDiff = roundCurrency(
    (printedGrandTotal || liveDocTotals.finalTotal) - liveDocTotals.finalTotal
  );

  return (
    <Modal
      id="ai-invoice-scanner-modal"
      isOpen={isOpen}
      onClose={onClose}
      title={
        mode === 'PO_RECEIVE'
          ? `AI Supplier Bill Scanner — ${purchaseOrder?.poNumber || 'PO'}`
          : 'AI Purchase Invoice Scanner'
      }
      subtitle="Upload PDF, choose a gallery photo, or capture with camera to auto-extract items, GST, and discounts"
      maxWidth="4xl"
    >
      {/* Hidden file inputs */}
      <input
        ref={pdfInputRef}
        type="file"
        accept="application/pdf,.pdf"
        onChange={handleFileInputChange}
        className="hidden"
      />
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/*"
        onChange={handleFileInputChange}
        className="hidden"
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handleFileInputChange}
        className="hidden"
      />

      {/* STEP 1: PICK SOURCE */}
      {step === 'PICK_SOURCE' && (
        <div className="space-y-4">
          {rawScanned && draftRows.length > 0 && (
            <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-200 text-xs text-indigo-950 flex flex-wrap items-center justify-between gap-2">
              <span>
                You already have <strong>{draftRows.length}</strong> extracted item(s) ready in review. Select a new bill to replace them, or return to review.
              </span>
              <button
                type="button"
                onClick={() => setStep('REVIEW')}
                className="px-3 py-1 rounded-lg bg-[#0D2149] text-white font-semibold hover:bg-[#16336e]"
              >
                Back to Extracted Review
              </button>
            </div>
          )}

          {liveCameraError && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>{liveCameraError}</span>
            </div>
          )}

          {isLiveCameraOpen ? (
            <div className="space-y-3">
              <div className="relative rounded-xl overflow-hidden bg-stone-950 border border-stone-800 aspect-[4/3] max-h-[380px] flex items-center justify-center">
                <video
                  ref={liveVideoRef}
                  autoPlay
                  playsInline
                  muted
                  className="w-full h-full object-contain"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={stopLiveCamera}
                  className="px-4 py-2 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-lg"
                >
                  Cancel Camera
                </button>
                <button
                  type="button"
                  onClick={handleCaptureLiveFrame}
                  className="inline-flex items-center gap-2 px-5 py-2.5 bg-[#0D2149] hover:bg-[#16336e] text-white text-xs font-bold rounded-lg shadow-sm"
                >
                  <Camera className="w-4 h-4 text-[#FF5A1F]" />
                  Capture &amp; Scan Invoice
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <button
                  id="ai-scan-upload-pdf-btn"
                  type="button"
                  onClick={() => pdfInputRef.current?.click()}
                  className="p-5 rounded-xl border-2 border-stone-200 hover:border-indigo-500 hover:bg-indigo-50/40 text-left transition-all group space-y-2.5"
                >
                  <div className="w-10 h-10 rounded-lg bg-indigo-100 text-indigo-700 flex items-center justify-center group-hover:bg-indigo-600 group-hover:text-white transition-colors">
                    <FileText className="w-5 h-5" />
                  </div>
                  <div>
                    <p className="text-sm font-bold text-stone-900">Upload Invoice PDF</p>
                    <p className="text-xs text-stone-500 mt-1">
                      Multi-page tax invoices &amp; supplier PDF bills (up to 20 MB, auto-chunked)
                    </p>
                  </div>
                </button>

                <button
                  id="ai-scan-upload-photo-btn"
                  type="button"
                  onClick={() => galleryInputRef.current?.click()}
                  className="p-5 rounded-xl border-2 border-stone-200 hover:border-amber-500 hover:bg-amber-50/40 text-left transition-all group space-y-2.5"
                >
                  <div className="w-10 h-10 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center group-hover:bg-amber-600 group-hover:text-white transition-colors">
                    <ImageIcon className="w-5 h-5" />
                  </div>
                  <div>
                    <p className="text-sm font-bold text-stone-900">Upload Photo from Gallery</p>
                    <p className="text-xs text-stone-500 mt-1">
                      Choose a clear JPG, PNG, or WEBP invoice photo from device
                    </p>
                  </div>
                </button>

                <div className="p-5 rounded-xl border-2 border-stone-200 hover:border-emerald-500 hover:bg-emerald-50/30 text-left transition-all space-y-2.5 flex flex-col justify-between">
                  <button
                    id="ai-scan-camera-capture-btn"
                    type="button"
                    onClick={() => cameraInputRef.current?.click()}
                    className="text-left group space-y-2.5 w-full"
                  >
                    <div className="w-10 h-10 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center group-hover:bg-emerald-600 group-hover:text-white transition-colors">
                      <Camera className="w-5 h-5" />
                    </div>
                    <div>
                      <p className="text-sm font-bold text-stone-900">Capture with Mobile Camera</p>
                      <p className="text-xs text-stone-500 mt-1">
                        Snap printed or handwritten bill directly using rear camera
                      </p>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={handleStartLiveCamera}
                    className="text-[11px] font-semibold text-emerald-700 hover:underline text-left pt-1"
                  >
                    Or open live camera viewfinder →
                  </button>
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 text-xs text-stone-600 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-start gap-2">
                  <Sparkles className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <span>
                    Extracts vendor, invoice #, date, HSN/SAC, item-wise GST % (CGST+SGST or IGST), item &amp; bill discounts, and preserves the original bill in Bill Records.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  className="text-xs font-semibold text-stone-700 hover:text-stone-900 whitespace-nowrap underline underline-offset-2 self-end sm:self-center"
                >
                  Enter Manually Instead
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* STEP 2: OPTIMIZATION, REAL-TIME PAGE EXTRACTION & LIVE PREVIEW */}
      {step === 'SCANNING' && (() => {
        const isDonePhase = scanProgress?.phase === 'DONE';
        const displayPct = isDonePhase
          ? 100
          : Math.max(4, Math.min(98, Math.round(scanProgress?.percent ?? 8)));
        const elapsedSec =
          typeof scanProgress?.elapsedMs === 'number'
            ? `${(scanProgress.elapsedMs / 1000).toFixed(1)}s`
            : null;
        const pageStatuses = scanProgress?.pageStatuses || [];
        const livePreviewItems = partialScanned?.items || [];

        return (
          <div className="py-6 px-3 sm:px-4 space-y-4 max-w-2xl mx-auto">
            <div className="text-center space-y-2">
              <div className="w-12 h-12 mx-auto rounded-2xl bg-[#0D2149] text-white flex items-center justify-center shadow-md">
                <Loader2 className="w-6 h-6 animate-spin text-[#FF5A1F]" />
              </div>
              <h4 className="text-base font-bold text-stone-900">
                {isRetryingPages
                  ? 'Retrying Failed Pages Only...'
                  : scanProgress?.phase === 'PREPARING'
                    ? 'Inspecting & Optimizing Invoice Pages...'
                    : scanProgress?.phase === 'UPLOADING'
                      ? scanProgress.totalChunks && scanProgress.totalChunks > 1
                        ? `Uploading Large Invoice (Part ${scanProgress.chunkIndex || 1} of ${scanProgress.totalChunks})...`
                        : 'Uploading Invoice Document...'
                      : scanProgress?.totalPages && scanProgress.totalPages > 1
                        ? `Reading Page ${scanProgress.currentPage || 1} of ${scanProgress.totalPages}...`
                        : 'Extracting Line Items, HSN & GST...'}
              </h4>
              <p className="text-xs text-stone-600">
                {scanProgress?.statusText ||
                  `Processing ${preparedFile?.fileName || 'uploaded invoice'}...`}
              </p>
            </div>

            {/* Honest progress bar (never shows 100% until extraction completes) */}
            <div className="space-y-2.5 text-left bg-stone-50 border border-stone-200 rounded-xl p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-semibold text-stone-700">
                <span>
                  {scanProgress?.phase === 'PREPARING'
                    ? 'Step 1 of 3 · Smart PDF Check'
                    : scanProgress?.phase === 'UPLOADING'
                      ? 'Step 2 of 3 · Fast Upload'
                      : 'Step 3 of 3 · Fast AI Extraction'}
                </span>
                <div className="flex items-center gap-2 font-mono text-[#0D2149]">
                  {typeof scanProgress?.extractedItemCount === 'number' &&
                    scanProgress.extractedItemCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-800 font-sans font-bold text-[10px]">
                        {scanProgress.extractedItemCount} items found
                      </span>
                    )}
                  {elapsedSec && <span className="text-stone-500">{elapsedSec}</span>}
                  <span>{displayPct}%</span>
                </div>
              </div>
              <progress
                max={100}
                value={displayPct}
                className="w-full h-2.5 rounded-full overflow-hidden appearance-none bg-stone-200 [&::-webkit-progress-bar]:bg-stone-200 [&::-webkit-progress-value]:bg-[#FF5A1F] [&::-webkit-progress-value]:transition-all [&::-moz-progress-bar]:bg-[#FF5A1F]"
              />

              {/* Per-page real-time status pills for multi-page invoices */}
              {pageStatuses.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {pageStatuses.map((ps) => {
                    const cls =
                      ps.status === 'DONE'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                        : ps.status === 'FAILED'
                          ? 'bg-rose-50 border-rose-200 text-rose-800'
                          : ps.status === 'PROCESSING'
                            ? 'bg-amber-50 border-amber-300 text-amber-900'
                            : 'bg-white border-stone-200 text-stone-500';
                    return (
                      <span
                        key={ps.pageIndex}
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-semibold ${cls}`}
                      >
                        {ps.status === 'PROCESSING' && (
                          <Loader2 className="w-2.5 h-2.5 animate-spin" />
                        )}
                        {ps.status === 'DONE' && <CheckCircle2 className="w-2.5 h-2.5" />}
                        {ps.status === 'FAILED' && <AlertTriangle className="w-2.5 h-2.5" />}
                        <span>
                          P{ps.pageIndex + 1} · {ps.source === 'TEXT' ? 'Text' : 'OCR'}
                          {ps.status === 'DONE' ? ` (${ps.itemCount})` : ''}
                        </span>
                      </span>
                    );
                  })}
                </div>
              )}

              {preparedFile && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-500 pt-0.5 border-t border-stone-200/70">
                  <span className="truncate max-w-[260px] font-mono">{preparedFile.fileName}</span>
                  <span>
                    {preparedFile.wasCompressed
                      ? `Optimized ${formatFileSizeHuman(preparedFile.originalSizeBytes)} → ${formatFileSizeHuman(preparedFile.optimizedSizeBytes)}`
                      : `Size: ${formatFileSizeHuman(preparedFile.optimizedSizeBytes)}`}
                    {typeof scanProgress?.completedPages === 'number' &&
                    typeof scanProgress?.totalPages === 'number' &&
                    scanProgress.totalPages > 1
                      ? ` · ${scanProgress.completedPages}/${scanProgress.totalPages} pages done`
                      : ''}
                  </span>
                </div>
              )}
            </div>

            {/* Progressive live item preview as pages complete */}
            {livePreviewItems.length > 0 && (
              <div className="border border-emerald-200 bg-emerald-50/40 rounded-xl overflow-hidden text-left">
                <div className="px-3 py-2 bg-emerald-50 border-b border-emerald-200 flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold text-emerald-900">
                    Live Preview · {livePreviewItems.length} items extracted so far
                  </span>
                  <span className="text-[10px] text-emerald-700 font-medium">
                    Remaining pages still reading…
                  </span>
                </div>
                <div className="max-h-40 overflow-y-auto divide-y divide-emerald-100/80 bg-white">
                  {livePreviewItems.slice(-8).map((it, idx) => (
                    <div
                      key={`${it.lineIndex}-${idx}`}
                      className="px-3 py-1.5 flex items-center justify-between gap-2 text-[11px]"
                    >
                      <span className="font-medium text-stone-800 truncate">{it.itemName}</span>
                      <span className="font-mono text-stone-600 shrink-0">
                        {it.quantity} {it.unit} · {currencySymbol}{it.rate.toFixed(2)} · {it.gstPercent}% GST
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="pt-1 flex flex-wrap items-center justify-center gap-2">
              {partialScanned && partialScanned.items.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    if (scanAbortRef.current) {
                      scanAbortRef.current.abort();
                      scanAbortRef.current = null;
                    }
                    const failedNums = pageJobs
                      .filter((j) => j.status === 'FAILED' || j.status === 'PENDING' || j.status === 'PROCESSING')
                      .map((j) => j.pageIndex + 1);
                    setPageJobs((prev) =>
                      prev.map((j) =>
                        j.status === 'DONE' ? j : { ...j, status: 'FAILED', error: 'Paused before finishing' }
                      )
                    );
                    setFailedPageNumbers(failedNums);
                    setScanProgress(null);
                    populateEditableReview(partialScanned);
                  }}
                  className="px-4 py-2 text-xs font-bold text-[#0D2149] bg-emerald-50 hover:bg-emerald-100 rounded-lg border border-emerald-300"
                >
                  Review {partialScanned.items.length} Extracted Items Now
                </button>
              )}
              <button
                type="button"
                onClick={startRescanPickSource}
                className="px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-100 rounded-lg border border-stone-200"
              >
                Cancel &amp; Choose Different File
              </button>
            </div>
          </div>
        );
      })()}

      {/* STEP 3: ERROR / FALLBACK */}
      {step === 'ERROR' && (
        <div className="space-y-4 py-4">
          <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 flex items-start gap-3 text-rose-900">
            <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="text-sm font-bold">
                {scanErrorCode === 'AI_CREDITS_DEPLETED'
                  ? 'Gemini API Credits Depleted'
                  : scanErrorCode === 'AI_KEY_MISSING'
                  ? 'AI Scanner Key Not Configured'
                  : scanErrorCode === 'AI_KEY_INVALID'
                  ? 'Gemini API Key Invalid or Unauthorized'
                  : scanErrorCode === 'AI_RATE_LIMITED'
                  ? 'AI Rate Limit Reached'
                  : scanErrorCode === 'AI_TIMEOUT'
                  ? 'Invoice Extraction Timed Out'
                  : scanErrorCode === 'FILE_TOO_LARGE'
                  ? 'Invoice File Exceeds Upload Limit'
                  : scanErrorCode === 'INVALID_INVOICE_FILE' || scanErrorCode === 'AI_INVALID_REQUEST'
                  ? 'Invoice Document Could Not Be Read'
                  : 'Automatic Invoice Extraction Failed'}
              </p>
              <p className="text-xs text-rose-800">{scanError}</p>
              {(preparedFile || lastSelectedFile) && (
                <p className="text-[11px] text-rose-700 font-medium pt-0.5">
                  Attached file preserved:{' '}
                  <span className="font-mono">
                    {preparedFile?.fileName || lastSelectedFile?.name || 'invoice'}
                  </span>{' '}
                  ({formatFileSizeHuman(preparedFile?.optimizedSizeBytes || lastSelectedFile?.size || 0)})
                </p>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
            <button
              type="button"
              onClick={startRescanPickSource}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-50 rounded-lg"
            >
              <Upload className="w-3.5 h-3.5" />
              Try Another File
            </button>

            <div className="flex flex-wrap items-center gap-2">
              {rawScanned && draftRows.length > 0 && (
                <button
                  type="button"
                  onClick={() => setStep('REVIEW')}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-indigo-800 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 rounded-lg"
                >
                  Back to Previous Review
                </button>
              )}
              {(preparedFile?.originalFile || lastSelectedFile) && (
                <button
                  type="button"
                  onClick={() =>
                    handleProcessSelectedFile((preparedFile?.originalFile || lastSelectedFile)!)
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-300 hover:bg-amber-100 rounded-lg"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Retry Scan
                </button>
              )}
              {(preparedFile || lastSelectedFile) && onAttachFileOnly && (
                <button
                  type="button"
                  onClick={() => {
                    const fileToAttach = preparedFile?.uploadFile || lastSelectedFile!;
                    const previewToAttach =
                      preparedFile?.previewUrl ||
                      lastSelectedPreviewUrl ||
                      URL.createObjectURL(fileToAttach);
                    onAttachFileOnly(fileToAttach, previewToAttach);
                    onClose();
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-[#0D2149] hover:bg-[#16336e] rounded-lg"
                >
                  Keep File Attached &amp; Enter Manually
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-100 rounded-lg"
              >
                Close &amp; Enter Manually
              </button>
            </div>
          </div>
        </div>
      )}

      {/* STEP 4: EDITABLE AI PREVIEW & MATCHING */}
      {step === 'REVIEW' && rawScanned && (
        <div className="space-y-4">
          {/* Top Confidence + Controls Bar */}
          <div className="p-3 rounded-xl bg-stone-50 border border-stone-200 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <ConfidenceBadge level={rawScanned.overallConfidence} />
              <span className="px-2 py-0.5 rounded bg-white border border-stone-200 font-semibold text-stone-700">
                {rawScanned.pageCount} {rawScanned.pageCount === 1 ? 'Page' : 'Pages'} · {draftRows.length} Items
                {scanElapsedMs !== null ? ` · ${(scanElapsedMs / 1000).toFixed(1)}s` : ''}
              </span>
              {scanSourceSummary && (
                <span className="px-2 py-0.5 rounded bg-sky-50 border border-sky-200 text-sky-800 font-semibold">
                  {scanSourceSummary}
                </span>
              )}
              <span className="px-2 py-0.5 rounded bg-teal-50 border border-teal-200 text-teal-800 font-semibold">
                {supplyType === 'INTER_STATE' ? 'IGST (Inter-State)' : 'CGST + SGST (Intra-State)'}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {preparedFile && (
                <button
                  type="button"
                  onClick={() => setShowDocPreview((p) => !p)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 text-xs font-semibold text-stone-800"
                >
                  {showDocPreview ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  {showDocPreview ? 'Hide Original Bill' : 'Preview Original Bill'}
                </button>
              )}
              <button
                type="button"
                onClick={startRescanPickSource}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-stone-300 bg-white hover:bg-stone-100 text-xs font-semibold text-stone-700"
              >
                <RefreshCw className="w-3.5 h-3.5" /> Rescan
              </button>
            </div>
          </div>

          {/* Original Document Preview Panel */}
          {showDocPreview && preparedFile && (
            <div className="border border-stone-300 rounded-xl overflow-hidden bg-stone-900">
              <div className="px-3 py-2 bg-stone-800 text-stone-200 text-xs flex items-center justify-between">
                <span className="font-mono truncate">{preparedFile.fileName}</span>
                <button
                  type="button"
                  onClick={() => setShowDocPreview(false)}
                  className="p-1 rounded hover:bg-stone-700 text-stone-300"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              {preparedFile.isPdf ? (
                <iframe
                  src={preparedFile.previewUrl}
                  title="Original Invoice PDF Preview"
                  className="w-full h-72 bg-white"
                />
              ) : (
                <div className="max-h-80 overflow-auto flex items-center justify-center p-2 bg-stone-950">
                  <img
                    src={preparedFile.previewUrl}
                    alt="Original Invoice Preview"
                    className="max-w-full max-h-72 object-contain rounded"
                  />
                </div>
              )}
            </div>
          )}

          {/* Partial Page Retry Banner (preserves succeeded items, zero re-upload) */}
          {failedPageNumbers.length > 0 && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-950 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="space-y-0.5">
                <div className="font-bold flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                  <span>
                    Page{failedPageNumbers.length > 1 ? 's' : ''} {failedPageNumbers.join(', ')} did not finish extracting
                  </span>
                </div>
                <p className="text-[11px] text-rose-800">
                  All {draftRows.length} items from completed pages are preserved below. Retry only the failed page{failedPageNumbers.length > 1 ? 's' : ''} without re-uploading.
                </p>
              </div>
              <button
                type="button"
                onClick={handleRetryFailedPages}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-700 hover:bg-rose-800 text-white text-xs font-bold shrink-0"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Retry Failed {failedPageNumbers.length === 1 ? 'Page' : `Pages (${failedPageNumbers.length})`}
              </button>
            </div>
          )}

          {/* Warnings & Uncertain Fields */}
          {(rawScanned.warnings.length > 0 || rawScanned.uncertainFields.length > 0) && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950 space-y-1">
              <div className="font-bold flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                <span>Please review highlighted fields before saving</span>
              </div>
              {rawScanned.uncertainFields.length > 0 && (
                <p className="text-[11px] text-amber-900">
                  Uncertain header fields: <strong>{rawScanned.uncertainFields.join(', ')}</strong>
                </p>
              )}
              {rawScanned.warnings.map((w, i) => (
                <p key={i} className="text-[11px] text-amber-900">
                  • {w}
                </p>
              ))}
            </div>
          )}

          {/* Duplicate Invoice Detection Alert */}
          {duplicateCheck.isDuplicate && (
            <div
              id="ai-duplicate-bill-alert"
              className="p-3.5 rounded-xl bg-rose-50 border-2 border-rose-300 text-xs text-rose-950 flex items-start gap-2.5"
            >
              <ShieldAlert className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-bold text-rose-900">Duplicate Invoice Prevented</p>
                <p className="text-[11px] text-rose-800">{duplicateCheck.reason}</p>
                <p className="text-[11px] text-rose-700 font-medium">
                  Update the Invoice / Bill Number below if this is a corrected bill, or cancel to avoid creating duplicate records.
                </p>
              </div>
            </div>
          )}

          {/* PO Matching Summary Banner */}
          {mode === 'PO_RECEIVE' && purchaseOrder && (
            <div className="p-3 rounded-xl bg-indigo-50/70 border border-indigo-200 space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Layers className="w-4 h-4 text-indigo-700" />
                  <span className="font-bold text-indigo-950">
                    PO Match Summary ({purchaseOrder.poNumber})
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {(
                    [
                      { key: 'ALL', label: `All (${draftRows.length})` },
                      { key: 'MATCHED', label: `Matched (${poCounts.matched})` },
                      { key: 'MISMATCHED', label: `Mismatched (${poCounts.mismatched})` },
                      { key: 'ADDITIONAL', label: `Additional (${poCounts.additional})` },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      onClick={() => setPoCategoryFilter(tab.key)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border transition-colors ${
                        poCategoryFilter === tab.key
                          ? 'bg-[#0D2149] text-white border-[#0D2149]'
                          : 'bg-white text-stone-700 border-stone-300 hover:bg-stone-100'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              {unbilledPoItems.length > 0 && (
                <div className="p-2 rounded-lg bg-white border border-indigo-200 text-[11px] text-stone-700">
                  <strong className="text-indigo-900">PO Items Not Billed on This Invoice:</strong>{' '}
                  {unbilledPoItems
                    .map((u) => `${u.itemName} (${u.remainingQty} ${u.unit})`)
                    .join(', ')}
                </div>
              )}
            </div>
          )}

          {/* Header Fields Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 p-3.5 rounded-xl border border-stone-200 bg-white">
            <div className="sm:col-span-2">
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] font-bold text-stone-700 uppercase tracking-wider">
                  Vendor *
                </label>
                {rawScanned.vendorName && (
                  <span className="text-[10px] text-stone-500 truncate max-w-[180px]" title={rawScanned.vendorName}>
                    OCR: {rawScanned.vendorName}
                  </span>
                )}
              </div>
              <select
                value={selectedVendorId}
                disabled={mode === 'PO_RECEIVE'}
                onChange={(e) => setSelectedVendorId(e.target.value)}
                className="w-full px-2.5 py-1.5 text-xs border border-stone-300 rounded-lg bg-white disabled:bg-stone-100"
              >
                {vendors.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                Invoice / Bill # *
              </label>
              <input
                type="text"
                value={invoiceNumber}
                onChange={(e) => setInvoiceNumber(e.target.value)}
                placeholder="e.g. INV-1042"
                className={`w-full px-2.5 py-1.5 text-xs border rounded-lg font-mono font-bold focus:outline-none ${
                  duplicateCheck.isDuplicate
                    ? 'border-rose-400 bg-rose-50 text-rose-900'
                    : 'border-stone-300 focus:border-amber-500'
                }`}
              />
            </div>

            <div>
              <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                Invoice Date *
              </label>
              <input
                type="date"
                value={invoiceDate}
                onChange={(e) => setInvoiceDate(e.target.value)}
                className="w-full px-2.5 py-1.5 text-xs border border-stone-300 rounded-lg focus:outline-none focus:border-amber-500"
              />
            </div>

            <div className="sm:col-span-2 flex items-center justify-between gap-2 pt-1">
              <SupplyTypeSelector
                value={supplyType}
                onChange={setSupplyType}
                compact
                idPrefix="ai-scan-supply"
              />
            </div>

            <div>
              <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                Overall Bill Discount ({currencySymbol})
              </label>
              <input
                type="number"
                min={0}
                step="0.01"
                value={overallDiscountAmount}
                onChange={(e) => setOverallDiscountAmount(Math.max(0, Number(e.target.value) || 0))}
                className="w-full px-2.5 py-1.5 text-xs border border-stone-300 rounded-lg font-mono text-right focus:outline-none focus:border-amber-500"
              />
              {overallDiscountAmount > 0 && (
                <label className="mt-1 flex items-center gap-1.5 text-[10px] text-stone-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={distributeOverallDiscount}
                    onChange={(e) => setDistributeOverallDiscount(e.target.checked)}
                    className="rounded text-amber-600"
                  />
                  <span>Allocate across items pro-rata</span>
                </label>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Round Off
                </label>
                <input
                  type="number"
                  step="0.01"
                  value={manualRoundOff}
                  onChange={(e) => setManualRoundOff(Number(e.target.value) || 0)}
                  className="w-full px-2 py-1.5 text-xs border border-stone-300 rounded-lg font-mono text-right"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Printed Total
                </label>
                <input
                  type="number"
                  step="0.01"
                  value={printedGrandTotal}
                  onChange={(e) => setPrintedGrandTotal(Number(e.target.value) || 0)}
                  className="w-full px-2 py-1.5 text-xs border border-stone-300 rounded-lg font-mono font-bold text-right"
                />
              </div>
            </div>
          </div>

          {/* Extracted Line Items */}
          <div className="border border-stone-200 rounded-xl overflow-hidden">
            <div className="px-3.5 py-2.5 bg-stone-50 border-b border-stone-200 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-bold text-stone-800 uppercase tracking-wider">
                Extracted Line Items ({visibleRowsWithIndex.length}) — Item-Wise GST Preserved
              </span>
              <button
                type="button"
                onClick={handleAddBlankDraftRow}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-stone-300 hover:bg-stone-100 text-xs font-semibold text-stone-800"
              >
                <Plus className="w-3.5 h-3.5" /> Add Line
              </button>
            </div>

            <div className="divide-y divide-stone-200 max-h-[340px] overflow-y-auto">
              {visibleRowsWithIndex.length === 0 ? (
                <div className="p-6 text-center text-xs text-stone-500">
                  No line items in this filter. Switch filter to All or add a line item manually.
                </div>
              ) : (
                visibleRowsWithIndex.map(({ row, idx }) => {
                  const calc = computedLineCalcs[idx];
                  const isMismatch = row.poMatchCategory === 'MISMATCHED';
                  const isAdditional = row.poMatchCategory === 'ADDITIONAL';
                  const isMatched = row.poMatchCategory === 'MATCHED';

                  return (
                    <div
                      key={row.rowKey}
                      className={`p-3 space-y-2.5 text-xs ${
                        isAdditional
                          ? 'bg-indigo-50/30'
                          : isMismatch
                          ? 'bg-amber-50/30'
                          : 'bg-white'
                      }`}
                    >
                      {/* Row Status Badges */}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-bold text-stone-500">#{idx + 1}</span>
                          {mode === 'PO_RECEIVE' && (
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                                isMatched
                                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                  : isMismatch
                                  ? 'bg-amber-100 text-amber-900 border-amber-300'
                                  : 'bg-indigo-100 text-indigo-800 border-indigo-200'
                              }`}
                            >
                              {isMatched
                                ? `Matched PO: ${row.matchedPoItemName || ''}`
                                : isMismatch
                                ? `Mismatch vs PO: ${row.matchedPoItemName || ''}`
                                : 'Additional Item (Not on PO)'}
                            </span>
                          )}
                          <ConfidenceBadge level={row.confidence} />
                          {row.uncertainFields.length > 0 && (
                            <span className="text-[10px] text-amber-800 font-medium">
                              Check: {row.uncertainFields.join(', ')}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              updateDraftRow(row.rowKey, {
                                isCustomItem: !row.isCustomItem,
                                stockTreatment: !row.isCustomItem
                                  ? 'BILL_RECORD_ONLY'
                                  : 'ADD_TO_INVENTORY',
                              })
                            }
                            className="text-[11px] font-semibold text-indigo-700 hover:underline"
                          >
                            {row.isCustomItem ? 'Link Inventory Item' : 'Use Custom Name'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemoveDraftRow(row.rowKey)}
                            className="p-1 text-stone-400 hover:text-rose-600 rounded"
                            title="Remove line item"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Mismatch explanation banner */}
                      {row.mismatchReasons && row.mismatchReasons.length > 0 && (
                        <div className="px-2.5 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-900">
                          {row.mismatchReasons.join(' · ')}
                        </div>
                      )}

                      {/* Editable Primary Row Fields */}
                      <div className="grid grid-cols-12 gap-2 items-end">
                        <div className="col-span-12 sm:col-span-5">
                          <label className="block text-[10px] font-bold uppercase text-stone-500 mb-1">
                            {row.isCustomItem ? 'Custom Item Name *' : 'Mapped Inventory Item *'}
                          </label>
                          {row.isCustomItem ? (
                            <input
                              type="text"
                              value={row.itemName}
                              onChange={(e) =>
                                updateDraftRow(row.rowKey, { itemName: e.target.value })
                              }
                              className="w-full px-2.5 py-1.5 text-xs border border-stone-300 rounded-lg bg-white font-medium"
                              placeholder="Enter item name"
                            />
                          ) : (
                            <InwardItemSearchSelector
                              rowId={row.rowKey}
                              items={activeItems}
                              selectedItemId={row.inventoryItemId}
                              duplicateItemIds={duplicateInventoryIds}
                              currencySymbol={currencySymbol}
                              onSelectItem={handleSelectInventoryForRow}
                            />
                          )}
                        </div>

                        <div className="col-span-4 sm:col-span-2">
                          <label className="block text-[10px] font-bold uppercase text-stone-500 mb-1">
                            Qty *
                          </label>
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={row.quantity}
                            onChange={(e) =>
                              updateDraftRow(row.rowKey, {
                                quantity: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                            className="w-full px-2 py-1.5 text-xs border border-stone-300 rounded-lg text-right font-mono font-bold"
                          />
                        </div>

                        <div className="col-span-4 sm:col-span-2">
                          <label className="block text-[10px] font-bold uppercase text-stone-500 mb-1">
                            Unit
                          </label>
                          {row.isCustomItem ? (
                            <select
                              value={
                                COMMON_INWARD_UNITS.includes(row.unit) ? row.unit : '__CUSTOM__'
                              }
                              onChange={(e) => {
                                if (e.target.value !== '__CUSTOM__') {
                                  updateDraftRow(row.rowKey, { unit: e.target.value });
                                }
                              }}
                              className="w-full px-2 py-1.5 text-xs border border-stone-300 rounded-lg bg-white"
                            >
                              {COMMON_INWARD_UNITS.map((u) => (
                                <option key={u} value={u}>
                                  {u}
                                </option>
                              ))}
                              {!COMMON_INWARD_UNITS.includes(row.unit) && (
                                <option value="__CUSTOM__">{row.unit}</option>
                              )}
                            </select>
                          ) : (
                            <input
                              type="text"
                              readOnly
                              value={row.unit}
                              className="w-full px-2 py-1.5 text-xs border border-stone-200 rounded-lg bg-stone-100 text-stone-600 font-mono"
                            />
                          )}
                        </div>

                        <div className="col-span-4 sm:col-span-3">
                          <label className="block text-[10px] font-bold uppercase text-stone-500 mb-1">
                            Rate ({currencySymbol}) *
                          </label>
                          <input
                            type="number"
                            min={0}
                            step="any"
                            value={row.rate}
                            onChange={(e) =>
                              updateDraftRow(row.rowKey, {
                                rate: Math.max(0, Number(e.target.value) || 0),
                              })
                            }
                            className="w-full px-2 py-1.5 text-xs border border-stone-300 rounded-lg text-right font-mono font-bold"
                          />
                        </div>
                      </div>

                      {/* Stock treatment selector for Inward or Additional PO items */}
                      {(mode === 'PURCHASE_INWARD' || isAdditional) && (
                        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                          <span className="text-[10px] font-bold uppercase text-stone-500">
                            Inventory Stock Action:
                          </span>
                          <div className="inline-flex rounded-lg border border-stone-200 bg-stone-100 p-0.5">
                            <button
                              type="button"
                              onClick={() =>
                                updateDraftRow(row.rowKey, { stockTreatment: 'ADD_TO_INVENTORY' })
                              }
                              className={`px-2.5 py-1 rounded text-[11px] font-semibold ${
                                row.stockTreatment === 'ADD_TO_INVENTORY'
                                  ? 'bg-white text-emerald-800 shadow-2xs border border-emerald-200'
                                  : 'text-stone-600'
                              }`}
                            >
                              Add to Inventory
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                updateDraftRow(row.rowKey, { stockTreatment: 'BILL_RECORD_ONLY' })
                              }
                              className={`px-2.5 py-1 rounded text-[11px] font-semibold ${
                                row.stockTreatment === 'BILL_RECORD_ONLY'
                                  ? 'bg-white text-stone-900 shadow-2xs border border-stone-300'
                                  : 'text-stone-600'
                              }`}
                            >
                              Bill Record Only
                            </button>
                          </div>
                        </div>
                      )}

                      {/* Item-wise GST, Discount & HSN/SAC Controls */}
                      <ItemTaxDiscountControls
                        idPrefix={`ai-row-${row.rowKey}`}
                        currencySymbol={currencySymbol}
                        supplyType={supplyType}
                        values={{
                          discountEnabled: effectiveRowsForTotal[idx].discountEnabled,
                          discountType: effectiveRowsForTotal[idx].discountType,
                          discountValue: effectiveRowsForTotal[idx].discountValue,
                          gstEnabled: row.gstEnabled,
                          gstPercent: row.gstPercent,
                          hsnSac: row.hsnSac,
                        }}
                        computed={calc}
                        onChange={(patch) => updateDraftRowTaxDiscount(row.rowKey, patch)}
                      />
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Live Totals Comparison & Apply Action */}
          <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-3 font-mono">
                <span>
                  Taxable: <strong>{currencySymbol}{liveDocTotals.taxableValue.toFixed(2)}</strong>
                </span>
                <span>
                  {supplyType === 'INTER_STATE' ? (
                    <>IGST: <strong>{currencySymbol}{liveDocTotals.igstTotal.toFixed(2)}</strong></>
                  ) : (
                    <>
                      CGST+SGST: <strong>{currencySymbol}{liveDocTotals.totalGst.toFixed(2)}</strong>
                    </>
                  )}
                </span>
                <span>
                  Calculated Total:{' '}
                  <strong className="text-sm text-stone-900">
                    {currencySymbol}{liveDocTotals.finalTotal.toFixed(2)}
                  </strong>
                </span>
              </div>
              {Math.abs(printedDiff) > 0.05 ? (
                <p className="text-[11px] text-amber-800 font-medium">
                  Printed total ({currencySymbol}{printedGrandTotal.toFixed(2)}) differs from calculated total by {currencySymbol}{Math.abs(printedDiff).toFixed(2)} — verify GST, discount, or round-off.
                </p>
              ) : (
                <p className="text-[11px] text-emerald-700 font-medium flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  Calculated totals match printed supplier invoice.
                </p>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-200/70 rounded-lg"
              >
                Cancel
              </button>
              <button
                id="ai-apply-scanned-bill-btn"
                type="button"
                disabled={draftRows.length === 0 || duplicateCheck.isDuplicate}
                onClick={handleApplyScannedInvoice}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-[#0D2149] hover:bg-[#16336e] text-white text-xs font-bold rounded-lg shadow-xs disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5 text-[#FF5A1F]" />
                {mode === 'PO_RECEIVE'
                  ? 'Apply to Receive Verification'
                  : 'Apply to Purchase Bill'}
              </button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
};
