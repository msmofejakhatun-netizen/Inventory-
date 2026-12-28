import type {
  IssueCorrectionItemDelta,
  IssueCorrectionStockAdjustment,
  IssueSession,
  IssueSessionItem,
  Item,
  UserRole,
} from '../types';
import { getCurrentItemValuationRate } from '../services/calculations.js';

export interface IssueEditLineInput {
  lineIndex: number;
  itemId: string;
  quantity: number;
}

export interface IssueEditPermissionContext {
  role: UserRole | null | undefined;
  hasIssueStockPermission: boolean;
}

export interface IssueEditStockImpactRow {
  itemId: string;
  itemName: string;
  unit: string;
  originalIssuedQty: number;
  updatedIssuedQty: number;
  issueQtyDelta: number; // updatedIssuedQty - originalIssuedQty
  stockDelta: number; // positive = return to store stock, negative = deduct from store stock
  currentStock: number;
  stockAfterCorrection: number;
  rate: number;
  valueDelta: number;
  isInsufficientStock: boolean;
  subsequentTxnCount: number;
  lastSubsequentTxnAt?: string;
}

export interface ComputeIssueEditPlanInput {
  session: IssueSession;
  editedLines: IssueEditLineInput[];
  updatedDepartmentId: string;
  updatedDepartmentName: string;
  updatedIssueDate: string;
  updatedNotes?: string;
  correctionReason: string;
  itemsById: Map<
    string,
    Pick<
      Item,
      | 'id'
      | 'name'
      | 'unit'
      | 'currentStock'
      | 'averageStockRate'
      | 'lastPurchaseRate'
      | 'currentItemRate'
      | 'status'
    >
  >;
  todayDateKey: string;
  actorRole: UserRole | null | undefined;
  hasIssueStockPermission: boolean;
  subsequentTxnsByItemId?: Map<string, { count: number; lastAt?: string }>;
}

export interface IssueEditPlanResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  hasChanges: boolean;
  hasItemOrQtyChanges: boolean;
  isDateOnlyEdit: boolean;
  hasStockAdjustment: boolean;
  hasNegativeStockError: boolean;
  isSignedSession: boolean;
  isHistoricalSession: boolean;
  requiresAuthorizedReview: boolean;
  actorCanReviewUnsafeEdit: boolean;
  updatedDepartmentId: string;
  updatedDepartmentName: string;
  updatedIssueDate: string;
  updatedIsBackdated: boolean;
  updatedNotes: string;
  correctionReason: string;
  updatedItems: IssueSessionItem[];
  updatedTotalValue: number;
  originalTotalValue: number;
  itemDeltas: IssueCorrectionItemDelta[];
  stockImpactRows: IssueEditStockImpactRow[];
  stockAdjustments: IssueCorrectionStockAdjustment[];
}

export const MIN_ISSUE_CORRECTION_REASON_LENGTH = 5;
export const MAX_ISSUE_CORRECTION_REASON_LENGTH = 400;
export const MAX_ISSUE_NOTES_LENGTH = 400;

export function roundIssueQty(val: number): number {
  return Number((Number.isFinite(val) ? val : 0).toFixed(2));
}

export function roundIssueCurrency(val: number): number {
  return Number((Number.isFinite(val) ? val : 0).toFixed(2));
}

function isValidCalendarDateKeyLocal(dateKey: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((dateKey || '').trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const utc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() + 1 === month &&
    utc.getUTCDate() === day
  );
}

function getSafeItemCurrentRate(
  item: Pick<Item, 'averageStockRate' | 'lastPurchaseRate' | 'currentItemRate'>
): number {
  return roundIssueCurrency(getCurrentItemValuationRate(item));
}

/**
 * RBAC check for editing Department Issued records.
 * Strictly honors existing permissions — NEVER auto-grants permissions.
 * - OWNER: full edit permission
 * - MANAGER: allowed when `issue_stock` permission is active
 * - STOREKEEPER: allowed when `issue_stock` permission is active
 * - DEPARTMENT_STAFF: denied by default; allowed ONLY if explicitly granted `issue_stock`
 */
export function canUserEditDepartmentIssue(ctx: IssueEditPermissionContext): boolean {
  if (!ctx.role) return false;
  const normalizedRole = String(ctx.role).trim().toUpperCase();
  if (normalizedRole === 'OWNER' || normalizedRole === 'MANAGER' || normalizedRole === 'SUPER_ADMIN') {
    return true;
  }
  return ctx.hasIssueStockPermission === true;
}

/**
 * RBAC check for changing the Issue Date on an existing Department Issued record.
 * Restricted strictly to OWNER, MANAGER, and SUPER_ADMIN roles.
 */
export function canUserEditDepartmentIssueDate(ctx: IssueEditPermissionContext): boolean {
  if (!ctx.role) return false;
  const normalizedRole = String(ctx.role).trim().toUpperCase();
  return normalizedRole === 'OWNER' || normalizedRole === 'MANAGER' || normalizedRole === 'SUPER_ADMIN';
}

/**
 * RBAC check for reviewing and approving edits on signed/completed or subsequently-transacted issue records.
 */
export function canUserReviewHistoricalIssueEdit(
  role: UserRole | null | undefined
): boolean {
  if (!role) return false;
  const normalizedRole = String(role).trim().toUpperCase();
  return normalizedRole === 'OWNER' || normalizedRole === 'MANAGER' || normalizedRole === 'SUPER_ADMIN';
}

/**
 * Generates a deterministic, Firestore-safe document ID for an issue correction
 * from `(sessionId, idempotencyKey)` so retries can never create duplicate stock adjustments.
 */
export function buildDeterministicIssueCorrectionId(
  sessionId: string,
  idempotencyKey: string
): string {
  const cleanSession = String(sessionId || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 24);
  const raw = `${sessionId}::${idempotencyKey}`;
  // Deterministic 64-bit FNV-1a style double hash (pure JS, works in browser & Node ESM)
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  const hashHex = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
  return `isscorr_${cleanSession}_${hashHex}`.slice(0, 80);
}

/**
 * Computes the complete, authoritative edit plan, per-item stock differences,
 * negative-stock safety blocks, historical/subsequent-transaction warnings, and audit deltas
 * for a Department Issued edit/correction.
 */
export function computeIssueEditPlan(input: ComputeIssueEditPlanInput): IssueEditPlanResult {
  const {
    session,
    editedLines,
    updatedDepartmentId,
    updatedDepartmentName,
    updatedIssueDate,
    updatedNotes,
    correctionReason,
    itemsById,
    todayDateKey,
    actorRole,
    hasIssueStockPermission,
    subsequentTxnsByItemId,
  } = input;

  const errors: string[] = [];
  const warnings: string[] = [];

  const permCtx: IssueEditPermissionContext = {
    role: actorRole,
    hasIssueStockPermission,
  };

  if (!canUserEditDepartmentIssue(permCtx)) {
    errors.push('You do not have permission to edit Department Issued records.');
  }

  const origItems = Array.isArray(session.items) ? session.items : [];
  if (origItems.length === 0) {
    errors.push('Original issue record contains no items to edit.');
  }

  const cleanDeptId = String(updatedDepartmentId || '').trim();
  const cleanDeptName = String(updatedDepartmentName || '').trim();
  if (!cleanDeptId || !cleanDeptName) {
    errors.push('Department is required.');
  }

  const cleanIssueDate = String(updatedIssueDate || '').trim();
  const issueDateChanged = cleanIssueDate !== String(session.issueDate || '').trim();
  if (!isValidCalendarDateKeyLocal(cleanIssueDate)) {
    errors.push('Please select a valid Issue Date (YYYY-MM-DD).');
  } else if (cleanIssueDate > todayDateKey) {
    errors.push(`Future Issue Dates are not allowed (today is ${todayDateKey}).`);
  }

  if (issueDateChanged && !canUserEditDepartmentIssueDate(permCtx)) {
    errors.push('Only Restaurant Owners or Managers can modify the Issue Date on an existing issue record.');
  }

  const cleanNotes = String(updatedNotes ?? '').trim().slice(0, MAX_ISSUE_NOTES_LENGTH);
  const origNotes = String(session.notes ?? '').trim();

  const cleanReason = String(correctionReason || '').trim();
  if (cleanReason.length < MIN_ISSUE_CORRECTION_REASON_LENGTH) {
    errors.push(`Please enter a clear correction reason (at least ${MIN_ISSUE_CORRECTION_REASON_LENGTH} characters).`);
  } else if (cleanReason.length > MAX_ISSUE_CORRECTION_REASON_LENGTH) {
    errors.push(`Correction reason cannot exceed ${MAX_ISSUE_CORRECTION_REASON_LENGTH} characters.`);
  }

  if (!Array.isArray(editedLines) || editedLines.length !== origItems.length) {
    errors.push('Edited item rows must match the original issue lines.');
  }

  const updatedItems: IssueSessionItem[] = [];
  const itemDeltas: IssueCorrectionItemDelta[] = [];
  const seenUpdatedItemIds = new Set<string>();

  // Track aggregated original & updated issued quantities per itemId so swaps and edits calculate net stock delta accurately
  const perItemAgg = new Map<
    string,
    {
      itemId: string;
      itemName: string;
      unit: string;
      originalIssuedQty: number;
      updatedIssuedQty: number;
      rate: number;
    }
  >();

  for (let i = 0; i < origItems.length; i += 1) {
    const orig = origItems[i];
    const origQty = roundIssueQty(Number(orig.quantity) || 0);
    const origRate = roundIssueCurrency(Number(orig.rate) || 0);
    const origValue = roundIssueCurrency(Number(orig.value) || origQty * origRate);

    const existingOrigAgg = perItemAgg.get(orig.itemId);
    if (existingOrigAgg) {
      existingOrigAgg.originalIssuedQty = roundIssueQty(existingOrigAgg.originalIssuedQty + origQty);
    } else {
      perItemAgg.set(orig.itemId, {
        itemId: orig.itemId,
        itemName: orig.itemName,
        unit: orig.unit,
        originalIssuedQty: origQty,
        updatedIssuedQty: 0,
        rate: origRate,
      });
    }

    const editRow = editedLines?.[i];
    if (!editRow) {
      continue;
    }

    const nextItemId = String(editRow.itemId || '').trim();
    const nextQty = roundIssueQty(Number(editRow.quantity));

    if (!nextItemId) {
      errors.push(`Line ${i + 1}: Please select an inventory item.`);
      continue;
    }

    if (seenUpdatedItemIds.has(nextItemId)) {
      errors.push(`Duplicate item selected on line ${i + 1}. Each item may appear only once per issue session.`);
    }
    seenUpdatedItemIds.add(nextItemId);

    if (!Number.isFinite(nextQty) || nextQty <= 0) {
      errors.push(`Line ${i + 1}: Issued quantity must be greater than 0.`);
      continue;
    }

    const itemChanged = nextItemId !== orig.itemId;
    const qtyChanged = Math.abs(nextQty - origQty) > 0.0001;
    const lineUnchanged = !itemChanged && !qtyChanged;
    const masterItem = itemsById.get(nextItemId);

    if (!masterItem && !lineUnchanged) {
      errors.push(`Line ${i + 1}: Selected inventory item was not found in store inventory.`);
      continue;
    }

    // For unchanged lines (e.g., date-only or department-only edits), preserve EVERY original field verbatim
    // so historical names, units, quantities, rates, originalRate/originalValue baselines, and totals never drift.
    const nextItemName = lineUnchanged
      ? orig.itemName
      : masterItem?.name || orig.itemName;
    const nextUnit = lineUnchanged
      ? orig.unit
      : masterItem?.unit || orig.unit;
    const nextRate = itemChanged
      ? getSafeItemCurrentRate(masterItem!)
      : origRate;
    if (itemChanged && nextRate <= 0) {
      warnings.push(
        `Current Rate is missing or unset for "${nextItemName}". Update its Current Rate in Current Stock so issue valuation is accurate.`
      );
    }
    const nextValue = lineUnchanged
      ? origValue
      : roundIssueCurrency(nextQty * nextRate);

    const nextSessionItem: IssueSessionItem = {
      itemId: nextItemId,
      itemName: nextItemName,
      unit: nextUnit,
      quantity: lineUnchanged ? origQty : nextQty,
      rate: nextRate,
      value: nextValue,
      ...(typeof orig.originalRate === 'number' ? { originalRate: orig.originalRate } : {}),
      ...(typeof orig.originalValue === 'number' ? { originalValue: orig.originalValue } : {}),
      ...(orig.issueRecordId ? { issueRecordId: orig.issueRecordId } : {}),
    };
    updatedItems.push(nextSessionItem);

    itemDeltas.push({
      lineIndex: i,
      originalItemId: orig.itemId,
      originalItemName: orig.itemName,
      originalUnit: orig.unit,
      originalQuantity: origQty,
      originalRate: origRate,
      originalValue: origValue,
      updatedItemId: nextItemId,
      updatedItemName: nextItemName,
      updatedUnit: nextUnit,
      updatedQuantity: lineUnchanged ? origQty : nextQty,
      updatedRate: nextRate,
      updatedValue: nextValue,
      itemChanged,
      quantityDelta: itemChanged ? nextQty : lineUnchanged ? 0 : roundIssueQty(nextQty - origQty),
      ...(orig.issueRecordId ? { issueRecordId: orig.issueRecordId } : {}),
    });

    const existingNextAgg = perItemAgg.get(nextItemId);
    if (existingNextAgg) {
      existingNextAgg.updatedIssuedQty = roundIssueQty(existingNextAgg.updatedIssuedQty + nextQty);
      existingNextAgg.itemName = nextItemName;
      existingNextAgg.unit = nextUnit;
      existingNextAgg.rate = nextRate;
    } else {
      perItemAgg.set(nextItemId, {
        itemId: nextItemId,
        itemName: nextItemName,
        unit: nextUnit,
        originalIssuedQty: 0,
        updatedIssuedQty: nextQty,
        rate: nextRate,
      });
    }
  }

  const stockImpactRows: IssueEditStockImpactRow[] = [];
  const stockAdjustments: IssueCorrectionStockAdjustment[] = [];
  let hasNegativeStockError = false;
  let hasStockAdjustment = false;
  const affectedItemsWithSubsequentTxns: string[] = [];

  for (const agg of perItemAgg.values()) {
    const master = itemsById.get(agg.itemId);
    const currentStock = roundIssueQty(Number(master?.currentStock ?? 0));
    const issueQtyDelta = roundIssueQty(agg.updatedIssuedQty - agg.originalIssuedQty);
    // Stock delta is opposite of issued delta:
    // - Reducing issue qty (10 -> 8 => issueQtyDelta = -2) => stockDelta = +2 (return 2 to store)
    // - Increasing issue qty (10 -> 12 => issueQtyDelta = +2) => stockDelta = -2 (deduct 2 from store)
    const stockDelta = roundIssueQty(-issueQtyDelta);
    const stockAfterCorrection = roundIssueQty(currentStock + stockDelta);
    const isInsufficientStock = stockDelta < 0 && stockAfterCorrection < 0;
    const subTxnInfo = subsequentTxnsByItemId?.get(agg.itemId);
    const subsequentTxnCount = subTxnInfo?.count || 0;

    if (Math.abs(stockDelta) > 0.0001) {
      hasStockAdjustment = true;
      if (subsequentTxnCount > 0) {
        affectedItemsWithSubsequentTxns.push(`${agg.itemName} (${subsequentTxnCount} later txn)`);
      }
      if (!master) {
        errors.push(`Store inventory record missing for "${agg.itemName}". Cannot adjust stock safely.`);
      } else if (isInsufficientStock) {
        hasNegativeStockError = true;
        errors.push(
          `Insufficient store stock for ${agg.itemName}. Available: ${currentStock} ${agg.unit}, additional deduction needed: ${Math.abs(
            stockDelta
          )} ${agg.unit}. Negative stock is not allowed.`
        );
      }

      stockAdjustments.push({
        itemId: agg.itemId,
        itemName: agg.itemName,
        unit: agg.unit,
        stockDelta,
        previousStock: currentStock,
        newStock: stockAfterCorrection,
        rate: agg.rate,
        value: roundIssueCurrency(Math.abs(stockDelta) * agg.rate),
      });
    }

    stockImpactRows.push({
      itemId: agg.itemId,
      itemName: agg.itemName,
      unit: agg.unit,
      originalIssuedQty: agg.originalIssuedQty,
      updatedIssuedQty: agg.updatedIssuedQty,
      issueQtyDelta,
      stockDelta,
      currentStock,
      stockAfterCorrection,
      rate: agg.rate,
      valueDelta: roundIssueCurrency(issueQtyDelta * agg.rate),
      isInsufficientStock,
      subsequentTxnCount,
      ...(subTxnInfo?.lastAt ? { lastSubsequentTxnAt: subTxnInfo.lastAt } : {}),
    });
  }

  const departmentChanged = cleanDeptId !== String(session.departmentId || '').trim();
  const notesChanged = cleanNotes !== origNotes;
  const anyItemLineChanged = itemDeltas.some(
    (d) => d.itemChanged || Math.abs(d.updatedQuantity - d.originalQuantity) > 0.0001
  );
  const isDateOnlyEdit =
    issueDateChanged && !departmentChanged && !notesChanged && !anyItemLineChanged;

  const hasChanges = departmentChanged || issueDateChanged || notesChanged || anyItemLineChanged;
  if (!hasChanges) {
    errors.push('No changes detected. Modify quantity, item, department, issue date, or remarks before saving.');
  }

  const isSignedSession =
    session.managerSignature?.status === 'SIGNED' ||
    session.receiverSignature?.status === 'SIGNED';
  const isHistoricalSession = Boolean(session.issueDate && session.issueDate < todayDateKey);

  if (isSignedSession) {
    warnings.push(
      hasStockAdjustment
        ? 'This issue record already has digital signature confirmation (completed record). Stock will be adjusted using the difference between original and corrected quantities, and this edit will be permanently logged.'
        : 'This issue record already has digital signature confirmation (completed record). Quantities and store stock will not change, and this edit will be permanently logged.'
    );
  }
  if (isHistoricalSession) {
    warnings.push(
      hasStockAdjustment
        ? `This is an older issue record (${session.issueDate}). Editing it adjusts current live store stock by the quantity difference only.`
        : `This is an older issue record (${session.issueDate}). No store stock quantity, item rate, or total value will be changed.`
    );
  }
  if (affectedItemsWithSubsequentTxns.length > 0) {
    warnings.push(
      `Subsequent stock transactions were recorded after this issue for: ${affectedItemsWithSubsequentTxns.join(
        ', '
      )}. Verify current physical stock before confirming.`
    );
  }

  const requiresAuthorizedReview =
    isSignedSession || (hasStockAdjustment && affectedItemsWithSubsequentTxns.length > 0);
  const actorCanReviewUnsafeEdit = canUserReviewHistoricalIssueEdit(actorRole);

  if (requiresAuthorizedReview && !actorCanReviewUnsafeEdit) {
    errors.push(
      'Authorized Owner or Manager review is required to edit a signed record or an item with subsequent stock transactions.'
    );
  }

  const originalTotalValue = roundIssueCurrency(
    origItems.reduce((sum, it) => sum + (Number(it.value) || 0), 0)
  );
  const updatedTotalValue = anyItemLineChanged
    ? roundIssueCurrency(updatedItems.reduce((sum, it) => sum + (Number(it.value) || 0), 0))
    : originalTotalValue;

  const resolveCreatedDateKey = (raw: unknown): string => {
    if (typeof raw === 'string') return raw.slice(0, 10);
    if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
      return raw.toISOString().slice(0, 10);
    }
    if (raw && typeof raw === 'object') {
      const maybeTs = raw as { toDate?: () => Date; seconds?: number };
      if (typeof maybeTs.toDate === 'function') {
        const d = maybeTs.toDate();
        if (d instanceof Date && !Number.isNaN(d.getTime())) {
          return d.toISOString().slice(0, 10);
        }
      }
      if (typeof maybeTs.seconds === 'number' && Number.isFinite(maybeTs.seconds)) {
        const d = new Date(maybeTs.seconds * 1000);
        if (!Number.isNaN(d.getTime())) {
          return d.toISOString().slice(0, 10);
        }
      }
    }
    return '';
  };
  const createdLocalDateKey = resolveCreatedDateKey(session.createdAt);
  const updatedIsBackdated = Boolean(
    isValidCalendarDateKeyLocal(cleanIssueDate) &&
      isValidCalendarDateKeyLocal(createdLocalDateKey) &&
      cleanIssueDate < createdLocalDateKey
  );

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    hasChanges,
    hasItemOrQtyChanges: anyItemLineChanged,
    isDateOnlyEdit,
    hasStockAdjustment,
    hasNegativeStockError,
    isSignedSession,
    isHistoricalSession,
    requiresAuthorizedReview,
    actorCanReviewUnsafeEdit,
    updatedDepartmentId: cleanDeptId,
    updatedDepartmentName: cleanDeptName,
    updatedIssueDate: cleanIssueDate,
    updatedIsBackdated,
    updatedNotes: cleanNotes,
    correctionReason: cleanReason,
    updatedItems,
    updatedTotalValue,
    originalTotalValue,
    itemDeltas,
    stockImpactRows,
    stockAdjustments,
  };
}

// =============================================================================
// PRICE-ONLY EDIT HELPERS (Zero stock / quantity / ledger side effects)
// =============================================================================

export interface IssuePriceEditPermissionContext {
  role: UserRole | null | undefined;
  hasManageInventoryPermission: boolean;
}

export interface IssuePriceEditLineInput {
  lineIndex: number;
  rate: number;
}

export interface IssuePriceChangeRow {
  lineIndex: number;
  itemId: string;
  itemName: string;
  unit: string;
  quantity: number;
  originalBaselineRate: number;
  previousRate: number;
  updatedRate: number;
  rateDelta: number; // updatedRate - previousRate
  originalBaselineValue: number;
  previousValue: number;
  updatedValue: number;
  valueDelta: number; // updatedValue - previousValue
  changed: boolean;
}

export interface ComputeIssuePriceEditPlanInput {
  session: IssueSession;
  editedPrices: IssuePriceEditLineInput[];
  correctionReason: string;
  actorRole: UserRole | null | undefined;
  hasManageInventoryPermission: boolean;
}

export interface IssuePriceEditPlanResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  hasChanges: boolean;
  changedLineCount: number;
  isSignedSession: boolean;
  correctionReason: string;
  updatedItems: IssueSessionItem[];
  originalBaselineTotalValue: number;
  previousTotalValue: number;
  updatedTotalValue: number;
  totalValueDelta: number; // updatedTotalValue - previousTotalValue
  priceChangeRows: IssuePriceChangeRow[];
  itemDeltas: IssueCorrectionItemDelta[];
  stockAdjustments: IssueCorrectionStockAdjustment[];
}

/**
 * RBAC check for editing prices/rates on already-issued Department items.
 * Financial correction is strictly restricted to authorized management:
 * - OWNER: always allowed
 * - MANAGER: allowed unless `manage_inventory` is explicitly revoked
 * - STOREKEEPER / DEPARTMENT_STAFF: denied by default; allowed ONLY if explicitly granted `manage_inventory`
 */
export function canUserEditIssuedPrice(ctx: IssuePriceEditPermissionContext): boolean {
  if (!ctx.role) return false;
  if (ctx.role === 'OWNER') return true;
  return ctx.hasManageInventoryPermission === true;
}

/**
 * Resolves the true original baseline rate of an issued item before any price edits,
 * checking `item.originalRate` first, then `session.originalSnapshot`, then current `item.rate`.
 */
export function getOriginalBaselineRate(
  session: Pick<IssueSession, 'originalSnapshot'>,
  item: Pick<IssueSessionItem, 'itemId' | 'rate' | 'originalRate'>,
  lineIndex?: number
): number {
  if (typeof item.originalRate === 'number' && Number.isFinite(item.originalRate)) {
    return roundIssueCurrency(item.originalRate);
  }
  const snapItems = session.originalSnapshot?.items;
  if (Array.isArray(snapItems)) {
    const byIndex =
      typeof lineIndex === 'number' && snapItems[lineIndex]?.itemId === item.itemId
        ? snapItems[lineIndex]
        : undefined;
    const match = byIndex || snapItems.find((s) => s.itemId === item.itemId);
    if (match && typeof match.rate === 'number' && Number.isFinite(match.rate)) {
      return roundIssueCurrency(match.rate);
    }
  }
  return roundIssueCurrency(Number(item.rate) || 0);
}

/**
 * Resolves the true original baseline line amount of an issued item before any price edits.
 */
export function getOriginalBaselineValue(
  session: Pick<IssueSession, 'originalSnapshot'>,
  item: Pick<IssueSessionItem, 'itemId' | 'quantity' | 'rate' | 'value' | 'originalRate' | 'originalValue'>,
  lineIndex?: number
): number {
  if (typeof item.originalValue === 'number' && Number.isFinite(item.originalValue)) {
    return roundIssueCurrency(item.originalValue);
  }
  const baselineRate = getOriginalBaselineRate(session, item, lineIndex);
  const qty = roundIssueQty(Number(item.quantity) || 0);
  return roundIssueCurrency(qty * baselineRate);
}

/**
 * Returns true if a session has any item whose current rate differs from its original baseline rate,
 * or if any correction record for the session is a `PRICE_ONLY` edit.
 */
export function hasSessionPriceChanges(
  session: Pick<IssueSession, 'items' | 'originalSnapshot'>,
  corrections?: Array<{ correctionType?: 'QUANTITY_OR_DETAILS' | 'PRICE_ONLY'; itemDeltas?: IssueCorrectionItemDelta[] }>
): boolean {
  if (
    Array.isArray(corrections) &&
    corrections.some(
      (c) =>
        c.correctionType === 'PRICE_ONLY' ||
        (Array.isArray(c.itemDeltas) &&
          c.itemDeltas.some((d) => Math.abs((Number(d.updatedRate) || 0) - (Number(d.originalRate) || 0)) > 0.0001))
    )
  ) {
    return true;
  }
  const items = Array.isArray(session.items) ? session.items : [];
  return items.some((it, idx) => {
    const baseRate = getOriginalBaselineRate(session, it, idx);
    const currentRate = roundIssueCurrency(Number(it.rate) || 0);
    return Math.abs(currentRate - baseRate) > 0.0001;
  });
}

/**
 * Pure validator & calculator for editing prices/rates on already-issued department records.
 * Guarantees:
 * - Item IDs, names, units, issued quantities, department, date, and notes are strictly untouched
 * - `stockAdjustments` is ALWAYS empty (`[]`) — zero stock ledger or balance impact
 * - Original baseline rates (`originalRate`/`originalValue`) are captured once and never overwritten
 */
export function computeIssuePriceEditPlan(
  input: ComputeIssuePriceEditPlanInput
): IssuePriceEditPlanResult {
  const { session, editedPrices, correctionReason, actorRole, hasManageInventoryPermission } = input;

  const errors: string[] = [];
  const warnings: string[] = [];

  if (!canUserEditIssuedPrice({ role: actorRole, hasManageInventoryPermission })) {
    errors.push(
      'Only authorized Restaurant Owners, Managers, or staff with Inventory Management permission can edit issued item prices.'
    );
  }

  const origItems = Array.isArray(session.items) ? session.items : [];
  if (origItems.length === 0) {
    errors.push('This issue record contains no items whose prices can be edited.');
  }

  const cleanReason = String(correctionReason || '').trim();
  if (cleanReason.length < MIN_ISSUE_CORRECTION_REASON_LENGTH) {
    errors.push(
      `Please enter a clear reason for the price change (at least ${MIN_ISSUE_CORRECTION_REASON_LENGTH} characters).`
    );
  } else if (cleanReason.length > MAX_ISSUE_CORRECTION_REASON_LENGTH) {
    errors.push(`Price change reason cannot exceed ${MAX_ISSUE_CORRECTION_REASON_LENGTH} characters.`);
  }

  const priceByIndex = new Map<number, number>();
  if (Array.isArray(editedPrices)) {
    for (const row of editedPrices) {
      priceByIndex.set(row.lineIndex, row.rate);
    }
  }

  const updatedItems: IssueSessionItem[] = [];
  const priceChangeRows: IssuePriceChangeRow[] = [];
  const itemDeltas: IssueCorrectionItemDelta[] = [];

  let changedLineCount = 0;

  for (let i = 0; i < origItems.length; i += 1) {
    const orig = origItems[i];
    const qty = roundIssueQty(Number(orig.quantity) || 0);
    const previousRate = roundIssueCurrency(Number(orig.rate) || 0);
    const previousValue = roundIssueCurrency(qty * previousRate);
    const baselineRate = getOriginalBaselineRate(session, orig, i);
    const baselineValue = roundIssueCurrency(qty * baselineRate);

    const rawNextRate = priceByIndex.has(i) ? priceByIndex.get(i) : previousRate;
    const parsedNextRate = Number(rawNextRate);

    if (!Number.isFinite(parsedNextRate) || parsedNextRate < 0) {
      errors.push(`Line ${i + 1} (${orig.itemName}): Please enter a valid non-negative rate.`);
      updatedItems.push({ ...orig });
      priceChangeRows.push({
        lineIndex: i,
        itemId: orig.itemId,
        itemName: orig.itemName,
        unit: orig.unit,
        quantity: qty,
        originalBaselineRate: baselineRate,
        previousRate,
        updatedRate: previousRate,
        rateDelta: 0,
        originalBaselineValue: baselineValue,
        previousValue,
        updatedValue: previousValue,
        valueDelta: 0,
        changed: false,
      });
      continue;
    }

    const updatedRate = roundIssueCurrency(parsedNextRate);
    const updatedValue = roundIssueCurrency(qty * updatedRate);
    const rateDelta = roundIssueCurrency(updatedRate - previousRate);
    const valueDelta = roundIssueCurrency(updatedValue - previousValue);
    const changed = Math.abs(rateDelta) > 0.0001;

    if (changed) {
      changedLineCount += 1;
      if (updatedRate === 0) {
        warnings.push(
          `"${orig.itemName}" rate is being set to 0.00. Confirm if this item should be valued at zero.`
        );
      }
    }

    // Preserve baseline originalRate/originalValue if this line is being edited or already had one
    const shouldKeepOriginalMeta = changed || typeof orig.originalRate === 'number';
    const nextItem: IssueSessionItem = {
      ...orig,
      quantity: qty,
      rate: updatedRate,
      value: updatedValue,
      ...(shouldKeepOriginalMeta
        ? {
            originalRate: baselineRate,
            originalValue: baselineValue,
          }
        : {}),
    };
    updatedItems.push(nextItem);

    priceChangeRows.push({
      lineIndex: i,
      itemId: orig.itemId,
      itemName: orig.itemName,
      unit: orig.unit,
      quantity: qty,
      originalBaselineRate: baselineRate,
      previousRate,
      updatedRate,
      rateDelta,
      originalBaselineValue: baselineValue,
      previousValue,
      updatedValue,
      valueDelta,
      changed,
    });

    itemDeltas.push({
      lineIndex: i,
      originalItemId: orig.itemId,
      originalItemName: orig.itemName,
      originalUnit: orig.unit,
      originalQuantity: qty,
      originalRate: previousRate,
      originalValue: previousValue,
      updatedItemId: orig.itemId,
      updatedItemName: orig.itemName,
      updatedUnit: orig.unit,
      updatedQuantity: qty,
      updatedRate,
      updatedValue,
      itemChanged: false,
      quantityDelta: 0,
      ...(orig.issueRecordId ? { issueRecordId: orig.issueRecordId } : {}),
    });
  }

  const hasChanges = changedLineCount > 0;
  if (!hasChanges && errors.length === 0) {
    errors.push('No price changes detected. Update at least one item rate before saving.');
  }

  const isSignedSession =
    session.managerSignature?.status === 'SIGNED' ||
    session.receiverSignature?.status === 'SIGNED';

  if (isSignedSession) {
    warnings.push(
      'This issue record already has digital signature confirmation. Only the item prices and valuation totals will be updated; quantities, signatures, and stock ledger remain untouched.'
    );
  }

  const originalBaselineTotalValue = roundIssueCurrency(
    priceChangeRows.reduce((sum, r) => sum + r.originalBaselineValue, 0)
  );
  const previousTotalValue = roundIssueCurrency(
    priceChangeRows.reduce((sum, r) => sum + r.previousValue, 0)
  );
  const updatedTotalValue = roundIssueCurrency(
    priceChangeRows.reduce((sum, r) => sum + r.updatedValue, 0)
  );
  const totalValueDelta = roundIssueCurrency(updatedTotalValue - previousTotalValue);

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    hasChanges,
    changedLineCount,
    isSignedSession,
    correctionReason: cleanReason,
    updatedItems,
    originalBaselineTotalValue,
    previousTotalValue,
    updatedTotalValue,
    totalValueDelta,
    priceChangeRows,
    itemDeltas,
    stockAdjustments: [],
  };
}

