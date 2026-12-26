/**
 * AI Purchase Invoice OCR Normalization, PO Matching & Duplicate Detection Utilities
 *
 * Shared cleanly across frontend views (`PurchasesView`, `PurchaseOrdersView`,
 * `AiInvoiceScannerModal`) and server extraction routes (`server/procurementCore.ts`).
 *
 * NOTE: Keep zero extensionless runtime relative imports (`import type` only) so this
 * module executes identically under Vite/TS and native Node.js ESM on Vercel.
 */

import type {
  DiscountType,
  GstSupplyType,
  Item,
  Purchase,
  PurchaseOrder,
  Vendor,
} from '../types';

export type AiInvoiceConfidenceLevel = 'HIGH' | 'MEDIUM' | 'LOW';

export type PoInvoiceMatchCategory = 'MATCHED' | 'MISMATCHED' | 'ADDITIONAL';

export interface AiScannedInvoiceItem {
  lineIndex: number;
  itemName: string;
  hsnSac: string;
  quantity: number;
  unit: string;
  rate: number;
  discountEnabled: boolean;
  discountType: DiscountType;
  discountValue: number;
  discountAmount: number;
  taxableAmount: number;
  gstEnabled: boolean;
  gstPercent: number;
  cgstPercent: number;
  sgstPercent: number;
  igstPercent: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  gstAmount: number;
  finalAmount: number;
  confidence: AiInvoiceConfidenceLevel;
  uncertainFields: string[];
  notes?: string;
}

export interface AiScannedInvoice {
  vendorName: string;
  vendorGstin: string;
  invoiceNumber: string;
  invoiceDate: string; // YYYY-MM-DD or ''
  supplyType: GstSupplyType;
  overallDiscountAmount: number;
  overallDiscountPercent: number;
  taxableTotal: number;
  cgstTotal: number;
  sgstTotal: number;
  igstTotal: number;
  totalGst: number;
  roundOff: number;
  grandTotal: number;
  pageCount: number;
  overallConfidence: AiInvoiceConfidenceLevel;
  uncertainFields: string[];
  warnings: string[];
  items: AiScannedInvoiceItem[];
}

export interface PoInvoiceMatchItemResult {
  lineIndex: number;
  invoiceItem: AiScannedInvoiceItem;
  category: PoInvoiceMatchCategory;
  matchedPoItemIndex: number | null;
  matchedPoItemId: string | null;
  matchedPoItemName: string | null;
  poOrderedQty: number;
  poRemainingQty: number;
  poEstimatedRate: number;
  poGstEnabled: boolean;
  poGstPercent: number;
  poHsnSac: string;
  matchScore: number;
  mismatchReasons: string[];
  suggestedInventoryItem: Item | null;
  suggestedInventoryScore: number;
}

export interface PoUnbilledItemInfo {
  poItemIndex: number;
  itemId: string;
  itemName: string;
  unit: string;
  orderedQty: number;
  remainingQty: number;
  estimatedRate: number;
}

export interface PoInvoiceMatchSummary {
  results: PoInvoiceMatchItemResult[];
  matchedCount: number;
  mismatchedCount: number;
  additionalCount: number;
  unbilledPoItems: PoUnbilledItemInfo[];
}

export interface DuplicateBillMatchResult {
  isDuplicate: boolean;
  matchingBill: Purchase | null;
  matchType: 'EXACT_VENDOR_AND_BILL' | 'SAME_VENDOR_NAME_AND_BILL' | null;
  reason: string;
}

const KNOWN_GST_RATES = [0, 2.5, 3, 5, 12, 18, 28];

function round2(n: number): number {
  const num = Number(n);
  if (!Number.isFinite(num) || Object.is(num, -0)) return 0;
  const eps = num >= 0 ? 1e-9 : -1e-9;
  const rounded = Math.round((num + eps) * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function parseNumericSafe(val: unknown): number {
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const cleaned = val.replace(/[₹$,\s]/g, '').trim();
    if (!cleaned) return NaN;
    return Number(cleaned);
  }
  return Number(val);
}

function clampNonNeg(val: unknown, fallback = 0): number {
  const num = parseNumericSafe(val);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return num;
}

function snapStandardGstIfClose(rawPct: number): number {
  const val = clampNonNeg(rawPct, 0);
  if (val > 100) return 100;
  for (const std of KNOWN_GST_RATES) {
    if (Math.abs(val - std) <= 0.15) return std;
  }
  return round2(val);
}

export function normalizeConfidenceLevel(raw: unknown): AiInvoiceConfidenceLevel {
  const upper = String(raw || '').trim().toUpperCase();
  if (upper === 'LOW') return 'LOW';
  if (upper === 'MEDIUM' || upper === 'MED') return 'MEDIUM';
  return 'HIGH';
}

/**
 * Normalizes varied printed invoice dates (DD/MM/YYYY, DD-MM-YYYY, DD-MMM-YYYY,
 * ISO strings, etc.) into `YYYY-MM-DD` when parseable, else returns `''`.
 */
export function normalizeExtractedDateToIsoKey(raw: unknown): string {
  const text = String(raw || '').trim();
  if (!text) return '';

  // Already YYYY-MM-DD (with optional time suffix)
  const isoMatch = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // DD/MM/YYYY or DD-MM-YYYY or DD.MM.YY
  const dmyNumMatch = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (dmyNumMatch) {
    const d = Number(dmyNumMatch[1]);
    const m = Number(dmyNumMatch[2]);
    let y = Number(dmyNumMatch[3]);
    if (y < 100) y += 2000;
    if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // Month name formats e.g. 14-Aug-2026 or 14 August 2026
  const MONTHS: Record<string, number> = {
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12,
  };
  const dmyTextMatch = text.match(/^(\d{1,2})[\s,-]+([a-zA-Z]+)[\s,-]+(\d{2,4})$/);
  if (dmyTextMatch) {
    const d = Number(dmyTextMatch[1]);
    const m = MONTHS[dmyTextMatch[2].toLowerCase()];
    let y = Number(dmyTextMatch[3]);
    if (y < 100) y += 2000;
    if (m && y >= 2000 && y <= 2100 && d >= 1 && d <= 31) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  return '';
}

function cleanUnitString(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return 'Unit';
  return s.slice(0, 24);
}

function sanitizeInvoiceText(raw: unknown, maxLen = 180): string {
  return String(raw || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/**
 * Sanitizes & validates raw JSON returned by the AI model into a mathematically
 * coherent `AiScannedInvoice` while preserving per-item GST rates & confidence flags.
 */
export function normalizeRawAiInvoicePayload(raw: any): AiScannedInvoice {
  const rawItems = Array.isArray(raw?.items)
    ? raw.items.filter((it: any) => it && typeof it === 'object')
    : [];

  const rawCgstTotal = clampNonNeg(raw?.cgstTotal);
  const rawSgstTotal = clampNonNeg(raw?.sgstTotal);
  const rawIgstTotal = clampNonNeg(raw?.igstTotal);
  const rawSupplyHint = String(raw?.supplyType || '').trim().toUpperCase();

  let detectedSupplyType: GstSupplyType = 'INTRA_STATE';
  if (rawIgstTotal > 0 && rawCgstTotal === 0 && rawSgstTotal === 0) {
    detectedSupplyType = 'INTER_STATE';
  } else if (rawSupplyHint === 'INTER_STATE' && rawCgstTotal === 0 && rawSgstTotal === 0) {
    detectedSupplyType = 'INTER_STATE';
  } else if (
    rawItems.some(
      (it: any) =>
        (clampNonNeg(it?.igstPercent) > 0 || clampNonNeg(it?.igstAmount) > 0) &&
        clampNonNeg(it?.cgstAmount) === 0 &&
        clampNonNeg(it?.sgstAmount) === 0
    )
  ) {
    detectedSupplyType = 'INTER_STATE';
  }

  const normalizedItems: AiScannedInvoiceItem[] = rawItems.map((it: any, idx: number) => {
    const itemName = sanitizeInvoiceText(it?.itemName || it?.description || `Item ${idx + 1}`, 160);
    const hsnSac = String(it?.hsnSac || '').trim().replace(/[^a-zA-Z0-9\-/\s]/g, '').slice(0, 20);
    let quantity = clampNonNeg(it?.quantity, 0);
    let rate = clampNonNeg(it?.rate, 0);

    const rawDiscountAmount = clampNonNeg(it?.discountAmount, 0);
    const rawDiscountVal = clampNonNeg(it?.discountValue, 0);
    const rawDiscountType: DiscountType =
      String(it?.discountType || '').trim().toUpperCase() === 'FIXED' ||
      String(it?.discountType || '').trim().toUpperCase() === 'AMOUNT' ||
      String(it?.discountType || '').trim().toUpperCase() === 'FLAT'
        ? 'FIXED'
        : 'PERCENT';

    const rawTaxable = clampNonNeg(it?.taxableAmount, 0);
    const rawFinal = clampNonNeg(it?.finalAmount, 0);

    // Recover missing rate/quantity safely if invoice only printed final/taxable line values
    if (quantity <= 0 && rawTaxable > 0 && rate > 0) {
      quantity = round2(rawTaxable / rate);
    }
    if (quantity <= 0) quantity = 1;

    if (rate <= 0 && rawTaxable > 0 && quantity > 0) {
      rate = round2((rawTaxable + rawDiscountAmount) / quantity);
    }

    const gross = round2(quantity * rate);

    let discountEnabled = Boolean(it?.discountEnabled) || rawDiscountAmount > 0 || rawDiscountVal > 0;
    let discountType: DiscountType = rawDiscountType;
    let discountValue = rawDiscountVal;
    let discountAmount = rawDiscountAmount;

    if (discountEnabled) {
      if (discountType === 'PERCENT') {
        if (discountValue <= 0 && discountAmount > 0 && gross > 0) {
          discountValue = round2((discountAmount / gross) * 100);
        }
        discountValue = Math.min(100, discountValue);
        if (discountAmount <= 0 && discountValue > 0 && gross > 0) {
          discountAmount = round2((gross * discountValue) / 100);
        }
      } else {
        if (discountValue <= 0 && discountAmount > 0) {
          discountValue = discountAmount;
        }
        discountValue = Math.min(gross, discountValue);
        discountAmount = round2(discountValue);
      }
      if (discountAmount <= 0 && discountValue <= 0) {
        discountEnabled = false;
      }
    }

    const computedTaxable = round2(Math.max(0, gross - discountAmount));
    const effectiveTaxable = rawTaxable > 0 ? rawTaxable : computedTaxable;

    const cgstAmtRaw = clampNonNeg(it?.cgstAmount, 0);
    const sgstAmtRaw = clampNonNeg(it?.sgstAmount, 0);
    const igstAmtRaw = clampNonNeg(it?.igstAmount, 0);
    const gstAmtRaw = clampNonNeg(it?.gstAmount, 0);
    const cgstPctRaw = clampNonNeg(it?.cgstPercent, 0);
    const sgstPctRaw = clampNonNeg(it?.sgstPercent, 0);
    const igstPctRaw = clampNonNeg(it?.igstPercent, 0);
    const explicitGstPct = clampNonNeg(it?.gstPercent, 0);

    let gstPercent = explicitGstPct;
    if (gstPercent <= 0) {
      if (cgstPctRaw > 0 || sgstPctRaw > 0) {
        gstPercent = cgstPctRaw + sgstPctRaw;
      } else if (igstPctRaw > 0) {
        gstPercent = igstPctRaw;
      } else if (effectiveTaxable > 0) {
        const inferredTaxAmt =
          gstAmtRaw > 0 ? gstAmtRaw : cgstAmtRaw + sgstAmtRaw + igstAmtRaw;
        if (inferredTaxAmt > 0) {
          gstPercent = snapStandardGstIfClose((inferredTaxAmt / effectiveTaxable) * 100);
        } else if (rawFinal > effectiveTaxable + 0.05) {
          gstPercent = snapStandardGstIfClose(
            ((rawFinal - effectiveTaxable) / effectiveTaxable) * 100
          );
        }
      }
    }

    gstPercent = Math.min(100, round2(gstPercent));
    const gstEnabled = gstPercent > 0;
    const finalGstPct = gstEnabled ? gstPercent : 0;

    let cgstPercent = 0;
    let sgstPercent = 0;
    let igstPercent = 0;
    let cgstAmount = 0;
    let sgstAmount = 0;
    let igstAmount = 0;
    let gstAmount = 0;

    if (finalGstPct > 0) {
      if (detectedSupplyType === 'INTER_STATE') {
        igstPercent = finalGstPct;
        igstAmount = igstAmtRaw > 0 ? round2(igstAmtRaw) : round2((computedTaxable * igstPercent) / 100);
        gstAmount = igstAmount;
      } else {
        cgstPercent = round2(finalGstPct / 2);
        sgstPercent = round2(finalGstPct / 2);
        if (cgstAmtRaw > 0 || sgstAmtRaw > 0) {
          cgstAmount = round2(cgstAmtRaw);
          sgstAmount = round2(sgstAmtRaw);
        } else {
          cgstAmount = round2((computedTaxable * cgstPercent) / 100);
          sgstAmount = round2((computedTaxable * sgstPercent) / 100);
        }
        gstAmount = round2(cgstAmount + sgstAmount);
      }
    }

    const finalAmount =
      rawFinal > 0 ? round2(rawFinal) : round2(computedTaxable + gstAmount);

    const uncertainFields: string[] = Array.isArray(it?.uncertainFields)
      ? it.uncertainFields.map((f: unknown) => String(f || '').trim()).filter(Boolean)
      : [];

    return {
      lineIndex: idx,
      itemName,
      hsnSac,
      quantity: Number(quantity.toFixed(4)),
      unit: cleanUnitString(it?.unit),
      rate: round2(rate),
      discountEnabled,
      discountType,
      discountValue: round2(discountValue),
      discountAmount: round2(discountAmount),
      taxableAmount: round2(effectiveTaxable),
      gstEnabled,
      gstPercent: finalGstPct,
      cgstPercent,
      sgstPercent,
      igstPercent,
      cgstAmount,
      sgstAmount,
      igstAmount,
      gstAmount,
      finalAmount,
      confidence: normalizeConfidenceLevel(it?.confidence),
      uncertainFields,
      notes: it?.notes ? sanitizeInvoiceText(it.notes, 160) : undefined,
    };
  });

  const sumItemsTaxable = round2(normalizedItems.reduce((s, it) => s + it.taxableAmount, 0));
  const sumItemsGst = round2(normalizedItems.reduce((s, it) => s + it.gstAmount, 0));

  const overallDiscountAmount = round2(clampNonNeg(raw?.overallDiscountAmount, 0));
  const overallDiscountPercent = round2(clampNonNeg(raw?.overallDiscountPercent, 0));
  const taxableTotal = round2(clampNonNeg(raw?.taxableTotal, sumItemsTaxable));
  const totalGst = round2(clampNonNeg(raw?.totalGst, sumItemsGst));
  const cgstTotal =
    detectedSupplyType === 'INTRA_STATE'
      ? round2(rawCgstTotal > 0 ? rawCgstTotal : totalGst / 2)
      : 0;
  const sgstTotal =
    detectedSupplyType === 'INTRA_STATE'
      ? round2(rawSgstTotal > 0 ? rawSgstTotal : totalGst / 2)
      : 0;
  const igstTotal =
    detectedSupplyType === 'INTER_STATE'
      ? round2(rawIgstTotal > 0 ? rawIgstTotal : totalGst)
      : 0;

  const roundOffNum = parseNumericSafe(raw?.roundOff);
  const roundOff = Number.isFinite(roundOffNum) && Math.abs(roundOffNum) <= 50 ? round2(roundOffNum) : 0;

  const computedGrandFallback = round2(taxableTotal + totalGst + roundOff);
  const grandTotal = round2(clampNonNeg(raw?.grandTotal, computedGrandFallback));

  const warnings: string[] = Array.isArray(raw?.warnings)
    ? raw.warnings.map((w: unknown) => sanitizeInvoiceText(w, 220)).filter(Boolean)
    : [];

  const uncertainFields: string[] = Array.isArray(raw?.uncertainFields)
    ? raw.uncertainFields.map((f: unknown) => sanitizeInvoiceText(f, 80)).filter(Boolean)
    : [];

  const pageCountRaw = Number(raw?.pageCount);
  const pageCount = Number.isFinite(pageCountRaw) && pageCountRaw >= 1 ? Math.round(pageCountRaw) : 1;

  return {
    vendorName: sanitizeInvoiceText(raw?.vendorName, 140),
    vendorGstin: String(raw?.vendorGstin || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 15),
    invoiceNumber: sanitizeInvoiceText(raw?.invoiceNumber, 64),
    invoiceDate: normalizeExtractedDateToIsoKey(raw?.invoiceDate),
    supplyType: detectedSupplyType,
    overallDiscountAmount,
    overallDiscountPercent,
    taxableTotal,
    cgstTotal,
    sgstTotal,
    igstTotal,
    totalGst,
    roundOff,
    grandTotal,
    pageCount,
    overallConfidence: normalizeConfidenceLevel(raw?.overallConfidence),
    uncertainFields,
    warnings,
    items: normalizedItems,
  };
}

/**
 * Distributes an overall invoice-level discount proportionally across line items
 * as line-level FIXED discounts so STOQO's unified per-line GST, taxable value,
 * WAC inventory costing, and backend validation match the invoice accurately.
 */
export function distributeOverallDiscountAcrossLines<
  T extends {
    quantity: number;
    rate: number;
    discountEnabled: boolean;
    discountType: DiscountType;
    discountValue: number;
  }
>(items: T[], overallDiscountAmount: number): T[] {
  const targetDisc = round2(clampNonNeg(overallDiscountAmount, 0));
  if (targetDisc <= 0 || items.length === 0) return items;

  // Compute each item's current pre-overall taxable net base
  const netBases = items.map((it) => {
    const gross = round2(clampNonNeg(it.quantity) * clampNonNeg(it.rate));
    if (!it.discountEnabled || clampNonNeg(it.discountValue) <= 0) return gross;
    const existingDisc =
      it.discountType === 'PERCENT'
        ? round2((gross * Math.min(100, clampNonNeg(it.discountValue))) / 100)
        : round2(Math.min(gross, clampNonNeg(it.discountValue)));
    return Math.max(0, round2(gross - existingDisc));
  });

  const totalBase = round2(netBases.reduce((s, b) => s + b, 0));
  if (totalBase <= 0) return items;

  const cappedDiscount = Math.min(targetDisc, totalBase);
  let remaining = cappedDiscount;
  let largestIdx = 0;
  for (let i = 1; i < netBases.length; i += 1) {
    if (netBases[i] > netBases[largestIdx]) largestIdx = i;
  }

  const shares = netBases.map((base, idx) => {
    if (idx === largestIdx) return 0;
    const share = round2((base / totalBase) * cappedDiscount);
    const bounded = Math.min(base, share);
    remaining = round2(remaining - bounded);
    return bounded;
  });
  shares[largestIdx] = Math.min(netBases[largestIdx], Math.max(0, round2(remaining)));

  return items.map((it, idx) => {
    const extraShare = shares[idx];
    if (extraShare <= 0) return it;
    const gross = round2(clampNonNeg(it.quantity) * clampNonNeg(it.rate));
    const existingDisc = it.discountEnabled
      ? it.discountType === 'PERCENT'
        ? round2((gross * Math.min(100, clampNonNeg(it.discountValue))) / 100)
        : round2(Math.min(gross, clampNonNeg(it.discountValue)))
      : 0;
    const combinedFixed = round2(Math.min(gross, existingDisc + extraShare));
    return {
      ...it,
      discountEnabled: combinedFixed > 0,
      discountType: 'FIXED' as DiscountType,
      discountValue: combinedFixed,
    };
  });
}

/**
 * Shared text normalization & token similarity scoring for matching vendors,
 * PO items, and inventory items without brittle exact-string assumptions.
 */
const LEGAL_SUFFIX_WORDS = new Set([
  'pvt', 'ltd', 'private', 'limited', 'llp', 'inc', 'co', 'corp',
  'm/s', 'ms', 'enterprises', 'enterprise', 'traders', 'trading',
  'foods', 'food', 'suppliers', 'supply', 'company', 'and', 'the', 'of',
]);

export function tokenizeComparableName(raw: string, stripBusinessWords = false): string[] {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return [];
  const tokens = cleaned.split(' ').filter(Boolean);
  if (!stripBusinessWords) return tokens;
  const filtered = tokens.filter((t) => !LEGAL_SUFFIX_WORDS.has(t));
  return filtered.length > 0 ? filtered : tokens;
}

export function computeNameSimilarityScore(aRaw: string, bRaw: string, stripBusinessWords = false): number {
  const normA = String(aRaw || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const normB = String(bRaw || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normA || !normB) return 0;
  if (normA === normB) return 1.0;

  const tokensA = tokenizeComparableName(aRaw, stripBusinessWords);
  const tokensB = tokenizeComparableName(bRaw, stripBusinessWords);
  if (tokensA.length === 0 || tokensB.length === 0) return 0;

  const joinedA = tokensA.join(' ');
  const joinedB = tokensB.join(' ');
  if (joinedA === joinedB) return 0.98;
  if (joinedA.includes(joinedB) || joinedB.includes(joinedA)) {
    const minLen = Math.min(joinedA.length, joinedB.length);
    const maxLen = Math.max(joinedA.length, joinedB.length);
    return Math.max(0.74, Number((0.72 + (0.23 * minLen) / maxLen).toFixed(3)));
  }

  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let exactOverlap = 0;
  for (const tok of setA) {
    if (setB.has(tok)) {
      exactOverlap += 1;
    } else {
      // Partial prefix overlap for plurals/abbreviations (e.g. tomato vs tomatoes, paneer vs panner)
      for (const bTok of setB) {
        if (tok.length >= 4 && bTok.length >= 4 && (tok.startsWith(bTok.slice(0, 4)) || bTok.startsWith(tok.slice(0, 4)))) {
          exactOverlap += 0.65;
          break;
        }
      }
    }
  }

  const unionSize = new Set([...setA, ...setB]).size;
  return unionSize > 0 ? Number((exactOverlap / unionSize).toFixed(3)) : 0;
}

export function findBestMatchingVendor(
  extractedVendorName: string,
  extractedVendorGstin: string,
  vendors: Vendor[]
): { vendor: Vendor | null; score: number; matchedBy: 'GSTIN' | 'NAME' | null } {
  const activeVendors = vendors.filter(
    (v) => (v as Vendor & { status?: string }).status !== 'inactive'
  );
  const cleanGstin = String(extractedVendorGstin || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

  if (cleanGstin.length >= 10) {
    const gstinMatch = activeVendors.find(
      (v) => String(v.gstNumber || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '') === cleanGstin
    );
    if (gstinMatch) {
      return { vendor: gstinMatch, score: 1.0, matchedBy: 'GSTIN' };
    }
  }

  if (!extractedVendorName.trim()) {
    return { vendor: null, score: 0, matchedBy: null };
  }

  let bestVendor: Vendor | null = null;
  let bestScore = 0;
  for (const v of activeVendors) {
    const score = computeNameSimilarityScore(extractedVendorName, v.name, true);
    if (score > bestScore) {
      bestScore = score;
      bestVendor = v;
    }
  }

  if (bestVendor && bestScore >= 0.45) {
    return { vendor: bestVendor, score: bestScore, matchedBy: 'NAME' };
  }
  return { vendor: null, score: 0, matchedBy: null };
}

export function findBestMatchingInventoryItem(
  itemName: string,
  hsnSac: string,
  inventoryItems: Item[],
  minScore = 0.52
): { item: Item | null; score: number } {
  const activeItems = inventoryItems.filter((it) => it.status !== 'inactive');
  const cleanName = sanitizeInvoiceText(itemName, 160);
  if (!cleanName) return { item: null, score: 0 };

  let bestItem: Item | null = null;
  let bestScore = 0;
  const cleanHsn = String(hsnSac || '').trim().replace(/\s+/g, '');

  for (const inv of activeItems) {
    let score = computeNameSimilarityScore(cleanName, inv.name, false);
    if (cleanHsn && String((inv as any).hsnSac || '').trim() === cleanHsn && score >= 0.35) {
      score = Math.min(1, score + 0.12);
    }
    if (score > bestScore) {
      bestScore = score;
      bestItem = inv;
    }
  }

  if (bestItem && bestScore >= minScore) {
    return { item: bestItem, score: bestScore };
  }
  return { item: null, score: 0 };
}

/**
 * Matches an AI-scanned supplier invoice against a specific Purchase Order's items
 * and store inventory, classifying each scanned line into:
 * - MATCHED
 * - MISMATCHED (qty, rate, GST %, or HSN/SAC discrepancy highlighted)
 * - ADDITIONAL (present on invoice, missing from PO)
 * Never rejects the invoice due to mismatches or additional items.
 */
export function matchScannedInvoiceToPo(
  scanned: AiScannedInvoice,
  po: PurchaseOrder,
  inventoryItems: Item[]
): PoInvoiceMatchSummary {
  const poItems = Array.isArray(po?.items) ? po.items : [];
  const usedPoIndices = new Set<number>();

  // Build candidate (invoiceIdx, poIdx, score) pairs sorted by descending score
  // so best 1-to-1 matches win cleanly even if line ordering differs on the bill.
  const candidates: Array<{ invIdx: number; poIdx: number; score: number }> = [];

  scanned.items.forEach((invLine, invIdx) => {
    poItems.forEach((poLine, poIdx) => {
      let score = computeNameSimilarityScore(invLine.itemName, poLine.itemName || '', false);
      const invHsn = String(invLine.hsnSac || '').trim();
      const poHsn = String(poLine.hsnSac || '').trim();
      if (invHsn && poHsn && invHsn === poHsn && score >= 0.3) {
        score = Math.min(1, score + 0.15);
      }
      if (score >= 0.48) {
        candidates.push({ invIdx, poIdx, score });
      }
    });
  });

  candidates.sort((a, b) => b.score - a.score);

  const assignedPoByInvIdx = new Map<number, { poIdx: number; score: number }>();
  for (const cand of candidates) {
    if (assignedPoByInvIdx.has(cand.invIdx)) continue;
    if (usedPoIndices.has(cand.poIdx)) continue;
    assignedPoByInvIdx.set(cand.invIdx, { poIdx: cand.poIdx, score: cand.score });
    usedPoIndices.add(cand.poIdx);
  }

  let matchedCount = 0;
  let mismatchedCount = 0;
  let additionalCount = 0;

  const results: PoInvoiceMatchItemResult[] = scanned.items.map((invLine, invIdx) => {
    const match = assignedPoByInvIdx.get(invIdx);
    if (!match) {
      additionalCount += 1;
      const invSuggestion = findBestMatchingInventoryItem(
        invLine.itemName,
        invLine.hsnSac,
        inventoryItems,
        0.52
      );
      return {
        lineIndex: invIdx,
        invoiceItem: invLine,
        category: 'ADDITIONAL',
        matchedPoItemIndex: null,
        matchedPoItemId: null,
        matchedPoItemName: null,
        poOrderedQty: 0,
        poRemainingQty: 0,
        poEstimatedRate: 0,
        poGstEnabled: false,
        poGstPercent: 0,
        poHsnSac: '',
        matchScore: 0,
        mismatchReasons: ['Not listed on original PO — add as extra item during verification'],
        suggestedInventoryItem: invSuggestion.item,
        suggestedInventoryScore: invSuggestion.score,
      };
    }

    const poLine = poItems[match.poIdx];
    const poOrderedQty = Number(poLine.orderedQty ?? poLine.recommendedQuantity ?? 0) || 0;
    const prevRecv = Number(poLine.previouslyReceivedQty ?? poLine.receivedQty ?? 0) || 0;
    const poRemainingQty = Math.max(0, round2(poOrderedQty - prevRecv));
    const poEstimatedRate = Number(poLine.estimatedRate ?? 0) || 0;
    const poGstEnabled = Boolean(poLine.gstEnabled);
    const poGstPercent = poGstEnabled ? Number(poLine.gstPercent || 0) : 0;
    const poHsnSac = String(poLine.hsnSac || '').trim();

    const mismatchReasons: string[] = [];
    const expectedQty = poRemainingQty > 0 ? poRemainingQty : poOrderedQty;

    if (Math.abs(invLine.quantity - expectedQty) > 0.01) {
      mismatchReasons.push(
        `Qty differs: PO expects ${expectedQty} ${poLine.unit || ''}, Invoice bills ${invLine.quantity} ${invLine.unit}`
      );
    }
    if (poEstimatedRate > 0 && Math.abs(invLine.rate - poEstimatedRate) > 0.05) {
      mismatchReasons.push(
        `Rate differs: PO est ${poEstimatedRate.toFixed(2)}, Invoice ${invLine.rate.toFixed(2)}`
      );
    }
    const invGstEff = invLine.gstEnabled ? invLine.gstPercent : 0;
    if (Math.abs(invGstEff - poGstPercent) > 0.05) {
      mismatchReasons.push(
        `GST differs: PO ${poGstPercent}%, Invoice ${invGstEff}%`
      );
    }
    if (poHsnSac && invLine.hsnSac && poHsnSac !== invLine.hsnSac) {
      mismatchReasons.push(`HSN/SAC differs: PO ${poHsnSac}, Invoice ${invLine.hsnSac}`);
    }

    const category: PoInvoiceMatchCategory =
      mismatchReasons.length > 0 ? 'MISMATCHED' : 'MATCHED';

    if (category === 'MATCHED') matchedCount += 1;
    else mismatchedCount += 1;

    return {
      lineIndex: invIdx,
      invoiceItem: invLine,
      category,
      matchedPoItemIndex: match.poIdx,
      matchedPoItemId: poLine.itemId || null,
      matchedPoItemName: poLine.itemName || null,
      poOrderedQty,
      poRemainingQty,
      poEstimatedRate,
      poGstEnabled,
      poGstPercent,
      poHsnSac,
      matchScore: match.score,
      mismatchReasons,
      suggestedInventoryItem:
        inventoryItems.find((x) => x.id === poLine.itemId) || null,
      suggestedInventoryScore: 1,
    };
  });

  const unbilledPoItems: PoUnbilledItemInfo[] = [];
  poItems.forEach((poLine, idx) => {
    if (usedPoIndices.has(idx)) return;
    const orderedQty = Number(poLine.orderedQty ?? poLine.recommendedQuantity ?? 0) || 0;
    const prevRecv = Number(poLine.previouslyReceivedQty ?? poLine.receivedQty ?? 0) || 0;
    const remainingQty = Math.max(0, round2(orderedQty - prevRecv));
    if (remainingQty <= 0 && orderedQty <= 0) return;
    unbilledPoItems.push({
      poItemIndex: idx,
      itemId: poLine.itemId,
      itemName: poLine.itemName,
      unit: poLine.unit,
      orderedQty,
      remainingQty,
      estimatedRate: Number(poLine.estimatedRate || 0),
    });
  });

  return {
    results,
    matchedCount,
    mismatchedCount,
    additionalCount,
    unbilledPoItems,
  };
}

export function normalizeBillNumberForDupCheck(raw: string): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/^#/, '');
}

export function normalizeVendorNameForDupCheck(raw: string): string {
  return tokenizeComparableName(raw, true).join(' ');
}

/**
 * Prevents duplicate invoice recording by checking normalized vendor + bill/invoice number
 * against all existing purchase bills for the store.
 */
export function findDuplicatePurchaseBill(params: {
  billNumber: string;
  vendorId?: string | null;
  vendorName?: string | null;
  purchases: Purchase[];
  excludePurchaseId?: string | null;
}): DuplicateBillMatchResult {
  const targetBillNorm = normalizeBillNumberForDupCheck(params.billNumber);
  if (!targetBillNorm) {
    return { isDuplicate: false, matchingBill: null, matchType: null, reason: '' };
  }

  const targetVendorId = String(params.vendorId || '').trim();
  const targetVendorNorm = normalizeVendorNameForDupCheck(params.vendorName || '');

  for (const existing of params.purchases || []) {
    if (!existing || (params.excludePurchaseId && existing.id === params.excludePurchaseId)) {
      continue;
    }
    const existingBillNorm = normalizeBillNumberForDupCheck(existing.billNumber);
    if (!existingBillNorm || existingBillNorm !== targetBillNorm) {
      continue;
    }

    const existingVendorId = String(existing.vendorId || '').trim();
    if (targetVendorId && existingVendorId && targetVendorId === existingVendorId) {
      return {
        isDuplicate: true,
        matchingBill: existing,
        matchType: 'EXACT_VENDOR_AND_BILL',
        reason: `Duplicate invoice detected: Bill #${existing.billNumber} for ${existing.vendorName} was already recorded on ${existing.billDate || existing.createdAt?.slice(0, 10) || 'earlier'} (Total ₹${Number(existing.netAmount ?? existing.totalAmount ?? 0).toFixed(2)}).`,
      };
    }

    const existingVendorNorm = normalizeVendorNameForDupCheck(existing.vendorName || '');
    if (
      targetVendorNorm &&
      existingVendorNorm &&
      (targetVendorNorm === existingVendorNorm ||
        computeNameSimilarityScore(params.vendorName || '', existing.vendorName || '', true) >= 0.8)
    ) {
      return {
        isDuplicate: true,
        matchingBill: existing,
        matchType: 'SAME_VENDOR_NAME_AND_BILL',
        reason: `Duplicate invoice detected: Bill #${existing.billNumber} from ${existing.vendorName} already exists in Bill Records.`,
      };
    }
  }

  return { isDuplicate: false, matchingBill: null, matchType: null, reason: '' };
}

/**
 * Expands ultra-compact Gemini JSON extraction keys into the canonical raw payload
 * shape consumed by `normalizeRawAiInvoicePayload`. Fully backward-compatible with
 * verbose/legacy payloads so callers can safely pass either form.
 */
export function expandCompactInvoicePayload(raw: any): any {
  if (!raw || typeof raw !== 'object') return {};

  const expandConfidence = (val: unknown): string => {
    const up = String(val || '').trim().toUpperCase();
    if (up === 'H' || up === 'HIGH') return 'HIGH';
    if (up === 'L' || up === 'LOW') return 'LOW';
    return 'MEDIUM';
  };

  const expandSupplyType = (val: unknown): string => {
    const up = String(val || '').trim().toUpperCase();
    if (up === 'INTER' || up === 'INTER_STATE' || up === 'IGST') return 'INTER_STATE';
    return 'INTRA_STATE';
  };

  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items = rawItems.map((it: any) => {
    if (!it || typeof it !== 'object') return {};
    // Preserve verbose item objects unchanged if already in long form
    if (it.itemName !== undefined && it.n === undefined) {
      return it;
    }
    const discPct = clampNonNeg(it.dp ?? it.discountPercent, 0);
    const discAmt = clampNonNeg(it.da ?? it.discountAmount, 0);
    const hasPercent = discPct > 0;
    const hasFixed = !hasPercent && discAmt > 0;
    const explicitType = String(it.dt || it.discountType || '').trim().toUpperCase();
    const discountType: DiscountType =
      explicitType === 'FIXED' || explicitType === 'F' || hasFixed ? 'FIXED' : 'PERCENT';
    const discountValue = hasPercent
      ? discPct
      : hasFixed
        ? discAmt
        : clampNonNeg(it.discountValue, 0);
    const gstPercent = clampNonNeg(it.g ?? it.gstPercent, 0);
    const cgstPercent = clampNonNeg(it.cp ?? it.cgstPercent, 0);
    const sgstPercent = clampNonNeg(it.sp ?? it.sgstPercent, 0);
    const igstPercent = clampNonNeg(it.ip ?? it.igstPercent, 0);
    const cgstAmount = clampNonNeg(it.ca ?? it.cgstAmount, 0);
    const sgstAmount = clampNonNeg(it.sa ?? it.sgstAmount, 0);
    const igstAmount = clampNonNeg(it.ia ?? it.igstAmount, 0);
    const uncertainFields = Array.isArray(it.uf)
      ? it.uf
      : Array.isArray(it.uncertainFields)
        ? it.uncertainFields
        : [];

    return {
      itemName: it.n ?? it.itemName ?? '',
      hsnSac: it.h ?? it.hsnSac ?? '',
      quantity: it.q ?? it.quantity ?? 0,
      unit: it.u ?? it.unit ?? '',
      rate: it.r ?? it.rate ?? 0,
      discountEnabled: hasPercent || hasFixed || Boolean(it.discountEnabled),
      discountType,
      discountValue,
      discountAmount: discAmt,
      taxableAmount: it.ta ?? it.taxableAmount ?? 0,
      gstEnabled: gstPercent > 0 || cgstPercent > 0 || sgstPercent > 0 || igstPercent > 0,
      gstPercent,
      cgstPercent,
      sgstPercent,
      igstPercent,
      cgstAmount,
      sgstAmount,
      igstAmount,
      gstAmount: it.ga ?? it.gstAmount ?? 0,
      finalAmount: it.fa ?? it.finalAmount ?? 0,
      confidence: expandConfidence(it.cf ?? it.confidence),
      uncertainFields,
      notes: it.nt ?? it.notes ?? undefined,
    };
  });

  // If header already uses verbose keys, keep them with expanded items
  const isVerboseHeader =
    raw.vendorName !== undefined ||
    raw.invoiceNumber !== undefined ||
    raw.grandTotal !== undefined;

  if (isVerboseHeader) {
    return {
      ...raw,
      items,
    };
  }

  return {
    vendorName: raw.v ?? '',
    vendorGstin: raw.vg ?? '',
    invoiceNumber: raw.no ?? '',
    invoiceDate: raw.dt ?? '',
    supplyType: expandSupplyType(raw.st),
    overallDiscountAmount: raw.od ?? 0,
    overallDiscountPercent: raw.op ?? 0,
    taxableTotal: raw.tt ?? 0,
    cgstTotal: raw.ct ?? 0,
    sgstTotal: raw.sgt ?? 0,
    igstTotal: raw.it ?? 0,
    totalGst: raw.tg ?? 0,
    roundOff: raw.ro ?? 0,
    grandTotal: raw.gt ?? 0,
    pageCount: raw.pc ?? 1,
    overallConfidence: expandConfidence(raw.cf),
    uncertainFields: Array.isArray(raw.uf) ? raw.uf : [],
    warnings: Array.isArray(raw.w) ? raw.w : [],
    items,
  };
}

const SUMMARY_PSEUDO_ROW_RE =
  /^(sub[\s-]?total|grand[\s-]?total|invoice[\s-]?total|net[\s-]?total|bill[\s-]?total|page[\s-]?total|total(\s+(qty|quantity|amount|tax|gst|value|taxable))?|c\/?f|b\/?f|carried[\s-]?forward|brought[\s-]?forward|round[\s-]?off|cgst(\s+total)?|sgst(\s+total)?|igst(\s+total)?|total\s+cgst|total\s+sgst|total\s+igst|discount(\s+total)?)$/i;

function buildItemBoundarySignature(it: AiScannedInvoiceItem): string {
  const normName = String(it.itemName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const normHsn = String(it.hsnSac || '').replace(/\s+/g, '').toUpperCase();
  return `${normName}|${normHsn}|${Number(it.quantity).toFixed(3)}|${Number(it.rate).toFixed(2)}|${Number(it.finalAmount).toFixed(2)}`;
}

/**
 * Safely combines page-by-page extracted invoice results into one canonical invoice.
 * - Prefers header metadata (vendor/invoice#/date/GSTIN) from the earliest page that has it.
 * - Prefers printed document summary totals (grandTotal/roundOff/tax totals) from the latest page.
 * - Filters accidental summary/carried-forward pseudo-rows and cross-page boundary duplicates
 *   while preserving legitimate repeated items within the same page.
 */
export function mergeExtractedInvoicePages(
  pages: Array<{ pageIndex: number; invoice: AiScannedInvoice }>,
  declaredTotalPages?: number
): AiScannedInvoice {
  const sorted = [...pages]
    .filter((p) => p && p.invoice)
    .sort((a, b) => a.pageIndex - b.pageIndex);

  if (sorted.length === 0) {
    return normalizeRawAiInvoicePayload({ items: [], pageCount: declaredTotalPages || 1 });
  }

  if (sorted.length === 1) {
    const single = sorted[0].invoice;
    const filteredItems = single.items
      .filter((it) => !SUMMARY_PSEUDO_ROW_RE.test(String(it.itemName || '').trim()))
      .map((it, idx) => ({ ...it, lineIndex: idx }));
    return {
      ...single,
      pageCount: Math.max(single.pageCount || 1, declaredTotalPages || 1),
      items: filteredItems,
    };
  }

  const pickFirst = <K extends keyof AiScannedInvoice>(key: K): AiScannedInvoice[K] => {
    for (const p of sorted) {
      const val = p.invoice[key];
      if (typeof val === 'string' && val.trim()) return val;
    }
    return sorted[0].invoice[key];
  };

  const vendorName = pickFirst('vendorName');
  const vendorGstin = pickFirst('vendorGstin');
  const invoiceNumber = pickFirst('invoiceNumber');
  const invoiceDate = pickFirst('invoiceDate');

  // If any page detected INTER_STATE with IGST > 0, keep INTER_STATE
  const hasInterState = sorted.some(
    (p) =>
      p.invoice.supplyType === 'INTER_STATE' ||
      p.invoice.igstTotal > 0 ||
      p.invoice.items.some((it) => it.igstAmount > 0 || it.igstPercent > 0)
  );
  const supplyType: GstSupplyType = hasInterState ? 'INTER_STATE' : 'INTRA_STATE';

  const mergedItems: AiScannedInvoiceItem[] = [];
  let prevPageTailSigs = new Set<string>();

  for (let pIdx = 0; pIdx < sorted.length; pIdx += 1) {
    const page = sorted[pIdx];
    const cleanRows = page.invoice.items.filter((it) => {
      const nameTrimmed = String(it.itemName || '').trim();
      if (!nameTrimmed) return false;
      if (SUMMARY_PSEUDO_ROW_RE.test(nameTrimmed)) return false;
      return true;
    });

    const curPageSigs = new Set<string>();
    const boundaryCheckWindow = Math.min(3, cleanRows.length);

    for (let rIdx = 0; rIdx < cleanRows.length; rIdx += 1) {
      const row = cleanRows[rIdx];
      const sig = buildItemBoundarySignature(row);
      // Skip exact duplicate only if it appears at the very top of a subsequent page
      // AND matches one of the last few rows of the immediately preceding page (overlap carry-over)
      if (pIdx > 0 && rIdx < boundaryCheckWindow && prevPageTailSigs.has(sig)) {
        continue;
      }
      mergedItems.push({
        ...row,
        lineIndex: mergedItems.length,
      });
      curPageSigs.add(sig);
    }

    // Track last 3 rows of current page for overlap boundary deduplication on next page
    prevPageTailSigs = new Set(cleanRows.slice(-3).map(buildItemBoundarySignature));
  }

  const sumTaxable = round2(mergedItems.reduce((s, it) => s + it.taxableAmount, 0));
  const sumCgst = round2(mergedItems.reduce((s, it) => s + it.cgstAmount, 0));
  const sumSgst = round2(mergedItems.reduce((s, it) => s + it.sgstAmount, 0));
  const sumIgst = round2(mergedItems.reduce((s, it) => s + it.igstAmount, 0));
  const sumGst = round2(mergedItems.reduce((s, it) => s + it.gstAmount, 0));
  const sumLineFinals = round2(mergedItems.reduce((s, it) => s + it.finalAmount, 0));

  // Prefer printed invoice summary from the latest page that has totals
  let lastSummaryPage: AiScannedInvoice | null = null;
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (sorted[i].invoice.grandTotal > 0) {
      lastSummaryPage = sorted[i].invoice;
      break;
    }
  }

  const lastDiscPage = [...sorted].reverse().find((p) => p.invoice.overallDiscountAmount > 0)?.invoice;
  const overallDiscountAmount = round2(lastDiscPage?.overallDiscountAmount || 0);
  const overallDiscountPercent = round2(lastDiscPage?.overallDiscountPercent || 0);

  const lastRoundPage = [...sorted].reverse().find((p) => Math.abs(p.invoice.roundOff) > 0)?.invoice;
  const roundOff = round2(lastRoundPage?.roundOff || 0);

  const hasReliablePrintedTotals = Boolean(
    lastSummaryPage &&
      lastSummaryPage.grandTotal > 0 &&
      // Guard against a page-1 subtotal accidentally masquerading as a full invoice grandTotal
      lastSummaryPage.grandTotal >= Math.max(0, sumLineFinals - overallDiscountAmount - 20) * 0.85
  );

  const taxableTotal =
    hasReliablePrintedTotals && lastSummaryPage && lastSummaryPage.taxableTotal >= sumTaxable * 0.85
      ? round2(lastSummaryPage.taxableTotal)
      : sumTaxable;

  const totalGst =
    hasReliablePrintedTotals && lastSummaryPage && lastSummaryPage.totalGst >= sumGst * 0.85
      ? round2(lastSummaryPage.totalGst)
      : sumGst;

  const cgstTotal =
    supplyType === 'INTRA_STATE'
      ? hasReliablePrintedTotals && lastSummaryPage && lastSummaryPage.cgstTotal > 0
        ? round2(lastSummaryPage.cgstTotal)
        : sumCgst > 0
          ? sumCgst
          : round2(totalGst / 2)
      : 0;
  const sgstTotal =
    supplyType === 'INTRA_STATE'
      ? hasReliablePrintedTotals && lastSummaryPage && lastSummaryPage.sgstTotal > 0
        ? round2(lastSummaryPage.sgstTotal)
        : sumSgst > 0
          ? sumSgst
          : round2(totalGst / 2)
      : 0;
  const igstTotal =
    supplyType === 'INTER_STATE'
      ? hasReliablePrintedTotals && lastSummaryPage && lastSummaryPage.igstTotal > 0
        ? round2(lastSummaryPage.igstTotal)
        : sumIgst > 0
          ? sumIgst
          : totalGst
      : 0;

  const grandTotal =
    hasReliablePrintedTotals && lastSummaryPage
      ? round2(lastSummaryPage.grandTotal)
      : round2(Math.max(0, taxableTotal + totalGst - overallDiscountAmount + roundOff));

  const warningsSet = new Set<string>();
  const uncertainSet = new Set<string>();
  let lowCount = 0;
  let medCount = 0;

  for (const p of sorted) {
    (p.invoice.warnings || []).forEach((w) => {
      if (w) warningsSet.add(w);
    });
    (p.invoice.uncertainFields || []).forEach((u) => {
      if (u) uncertainSet.add(u);
    });
    if (p.invoice.overallConfidence === 'LOW') lowCount += 1;
    else if (p.invoice.overallConfidence === 'MEDIUM') medCount += 1;
  }

  const lowItems = mergedItems.filter((it) => it.confidence === 'LOW').length;
  const overallConfidence: AiInvoiceConfidenceLevel =
    lowCount > 0 || (mergedItems.length > 0 && lowItems / mergedItems.length > 0.25)
      ? 'LOW'
      : medCount > 0 || lowItems > 0
        ? 'MEDIUM'
        : 'HIGH';

  return {
    vendorName,
    vendorGstin,
    invoiceNumber,
    invoiceDate,
    supplyType,
    overallDiscountAmount,
    overallDiscountPercent,
    taxableTotal,
    cgstTotal,
    sgstTotal,
    igstTotal,
    totalGst,
    roundOff,
    grandTotal,
    pageCount: Math.max(declaredTotalPages || 0, sorted.length),
    overallConfidence,
    uncertainFields: Array.from(uncertainSet),
    warnings: Array.from(warningsSet),
    items: mergedItems,
  };
}

