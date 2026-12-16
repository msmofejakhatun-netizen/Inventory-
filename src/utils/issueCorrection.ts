import type {
  IssueCorrectionItemDelta,
  IssueCorrectionStockAdjustment,
  IssueSession,
  IssueSessionItem,
  Item,
  UserRole,
} from '../types';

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

function getSafeItemWacRate(
  item: Pick<Item, 'averageStockRate' | 'lastPurchaseRate' | 'currentItemRate'>
): number {
  const avg = Number(item.averageStockRate);
  if (Number.isFinite(avg) && avg > 0) return roundIssueCurrency(avg);
  const last = Number(item.lastPurchaseRate);
  if (Number.isFinite(last) && last > 0) return roundIssueCurrency(last);
  const current = Number(item.currentItemRate);
  if (Number.isFinite(current) && current > 0) return roundIssueCurrency(current);
  return 0;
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
  if (ctx.role === 'OWNER') return true;
  return ctx.hasIssueStockPermission === true;
}

/**
 * RBAC check for changing the Issue Date on an existing Department Issued record.
 * Restricted strictly to OWNER and authorized MANAGER roles.
 */
export function canUserEditDepartmentIssueDate(ctx: IssueEditPermissionContext): boolean {
  if (!ctx.role) return false;
  if (ctx.role === 'OWNER') return true;
  return ctx.role === 'MANAGER' && ctx.hasIssueStockPermission === true;
}

/**
 * RBAC check for reviewing and approving edits on signed/completed or subsequently-transacted issue records.
 */
export function canUserReviewHistoricalIssueEdit(
  role: UserRole | null | undefined
): boolean {
  return role === 'OWNER' || role === 'MANAGER';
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
    const masterItem = itemsById.get(nextItemId);

    if (!masterItem) {
      errors.push(`Line ${i + 1}: Selected inventory item was not found in store inventory.`);
      continue;
    }

    const nextItemName = masterItem.name || orig.itemName;
    const nextUnit = masterItem.unit || orig.unit;
    // Preserve original historical WAC rate when item is unchanged; use new item's authoritative WAC when swapped
    const nextRate = itemChanged ? getSafeItemWacRate(masterItem) : origRate;
    const nextValue = roundIssueCurrency(nextQty * nextRate);

    const nextSessionItem: IssueSessionItem = {
      itemId: nextItemId,
      itemName: nextItemName,
      unit: nextUnit,
      quantity: nextQty,
      rate: nextRate,
      value: nextValue,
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
      updatedQuantity: nextQty,
      updatedRate: nextRate,
      updatedValue: nextValue,
      itemChanged,
      quantityDelta: itemChanged ? nextQty : roundIssueQty(nextQty - origQty),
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
      'This issue record already has digital signature confirmation (completed record). Stock will be adjusted using the difference between original and corrected quantities, and this edit will be permanently logged.'
    );
  }
  if (isHistoricalSession) {
    warnings.push(
      `This is an older issue record (${session.issueDate}). Editing it adjusts current live store stock by the quantity difference only.`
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
  const updatedTotalValue = roundIssueCurrency(
    updatedItems.reduce((sum, it) => sum + (Number(it.value) || 0), 0)
  );

  const createdLocalDateKey = String(session.createdAt || '').slice(0, 10);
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
