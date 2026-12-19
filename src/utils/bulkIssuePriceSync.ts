import type {
  Issue,
  IssueCorrectionItemDelta,
  IssueCorrectionRecord,
  IssueSession,
  IssueSessionItem,
  Item,
} from '../types';
import { getAuthoritativeAverageRate } from '../services/calculations';
import { resolveCurrentIssueRate } from './issueManagement';
import {
  getOriginalBaselineRate,
  getOriginalBaselineValue,
  roundIssueCurrency,
  roundIssueQty,
} from './issueCorrection';

export type BulkPriceRateMode = 'CURRENT_RATE' | 'WAC';

export type SkippedItemReason =
  | 'NOT_FOUND_IN_INVENTORY'
  | 'MISSING_CURRENT_RATE'
  | 'INVALID_RECORD_METADATA';

export interface ManualSkippedItemMapping {
  targetItemId?: string;
  manualRate?: number;
}

export interface BulkSyncSkippedItemSummary {
  key: string;
  itemId: string;
  itemName: string;
  unit: string;
  reason: SkippedItemReason;
  reasonLabel: string;
  affectedLinesCount: number;
  totalIssuedQty: number;
  departments: string[];
  issueNumbers: string[];
}

export interface BulkSyncPreviewLine {
  recordId: string;
  issueNumber: string;
  issueDate: string;
  departmentName: string;
  isLegacy: boolean;
  itemId: string;
  itemName: string;
  unit: string;
  quantity: number;
  previousRate: number;
  newRate: number;
  previousValue: number;
  newValue: number;
  valueDelta: number;
  matchedBy: 'ID' | 'NAME' | 'MANUAL_MAP' | 'MANUAL_RATE';
  mappedItemName?: string;
}

export interface BulkSyncLinkedIssueUpdate {
  issueId: string;
  previousEditCount: number;
  hasOriginalRate: boolean;
  hasOriginalValue: boolean;
  originalBaselineRate: number;
  originalBaselineValue: number;
  newRate: number;
  newValue: number;
}

export interface BulkSyncSessionUpdate {
  session: IssueSession;
  issueNumber: string;
  issueDate: string;
  departmentId: string;
  departmentName: string;
  previousEditCount: number;
  hasOriginalSnapshot: boolean;
  updatedItems: IssueSessionItem[];
  previousTotalValue: number;
  newTotalValue: number;
  totalValueDelta: number;
  changedLineCount: number;
  itemDeltas: IssueCorrectionItemDelta[];
  linkedIssueUpdates: BulkSyncLinkedIssueUpdate[];
}

export interface BulkSyncLegacyIssueUpdate {
  issue: Issue;
  issueNumber: string;
  issueDate: string;
  departmentId: string;
  departmentName: string;
  previousEditCount: number;
  hasOriginalRate: boolean;
  hasOriginalValue: boolean;
  previousRate: number;
  newRate: number;
  previousValue: number;
  newValue: number;
  originalBaselineRate: number;
  originalBaselineValue: number;
  itemDelta: IssueCorrectionItemDelta;
  sessionItemBefore: IssueSessionItem;
  sessionItemAfter: IssueSessionItem;
}

export interface BulkIssuePriceSyncSummary {
  totalRecordsScanned: number;
  totalItemLinesScanned: number;
  affectedSessionsCount: number;
  affectedLegacyIssuesCount: number;
  totalAffectedRecords: number;
  totalUpdatedItemLines: number;
  alreadyUpToDateLinesCount: number;
  skippedLinesCount: number;
  uniqueSkippedItemsCount: number;
  affectedDepartmentsCount: number;
  previousTotalValue: number;
  updatedTotalValue: number;
  totalValueDelta: number;
}

export interface BulkIssuePriceSyncPlan {
  rateMode: BulkPriceRateMode;
  summary: BulkIssuePriceSyncSummary;
  affectedDepartments: string[];
  sessionUpdates: BulkSyncSessionUpdate[];
  legacyIssueUpdates: BulkSyncLegacyIssueUpdate[];
  previewLines: BulkSyncPreviewLine[];
  skippedItems: BulkSyncSkippedItemSummary[];
}

export interface BulkPriceRunHistoryEntry {
  runId: string;
  createdAt: string;
  editedByName: string;
  editedByRole: string;
  rateModeLabel: string;
  recordsUpdated: number;
  itemLinesUpdated: number;
  previousTotalValue: number;
  updatedTotalValue: number;
  totalValueDelta: number;
  reason: string;
}

export function getSafeEditCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

export function isValidIssueDateString(val: unknown, minYear = 1970): val is string {
  if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const year = Number(val.slice(0, 4));
  const month = Number(val.slice(5, 7));
  const day = Number(val.slice(8, 10));
  return year >= minYear && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

export function sanitizeIssueDate(rawDate: unknown, fallbackIso?: unknown): string {
  if (isValidIssueDateString(rawDate, 2000)) return rawDate;
  if (typeof fallbackIso === 'string') {
    const candidate = fallbackIso.slice(0, 10);
    if (isValidIssueDateString(candidate, 2000)) return candidate;
  }
  if (isValidIssueDateString(rawDate, 1970)) return rawDate;
  return new Date().toISOString().slice(0, 10);
}

export function sanitizeIssueNumber(raw: unknown, fallbackId: string): string {
  const clean = String(raw || '').trim();
  if (clean.length > 0) return clean.slice(0, 40);
  const safeSuffix = String(fallbackId || 'ITEM').replace(/[^a-zA-Z0-9-]/g, '').slice(-8).toUpperCase();
  return `LEGACY-${safeSuffix || '0000'}`.slice(0, 40);
}

function normalizeNameKey(name: string | undefined | null): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function resolveRateForMode(
  item: Item,
  rateMode: BulkPriceRateMode
): { rate: number; isMissing: boolean; reasonLabel: string } {
  if (rateMode === 'WAC') {
    const wac = roundIssueCurrency(getAuthoritativeAverageRate(item));
    if (wac <= 0) {
      return {
        rate: 0,
        isMissing: true,
        reasonLabel: 'No WAC / Current Rate configured',
      };
    }
    return { rate: wac, isMissing: false, reasonLabel: '' };
  }

  const info = resolveCurrentIssueRate(item);
  if (info.isMissing || info.rate <= 0) {
    return {
      rate: 0,
      isMissing: true,
      reasonLabel: 'Current Rate is missing or set to 0',
    };
  }
  return { rate: roundIssueCurrency(info.rate), isMissing: false, reasonLabel: '' };
}

interface ItemLookupResult {
  item: Item | null;
  matchedBy: 'ID' | 'NAME' | null;
}

function buildItemLookup(items: Item[]): {
  find: (itemId: string, itemName: string) => ItemLookupResult;
} {
  const byId = new Map<string, Item>();
  const byNameBuckets = new Map<string, Item[]>();

  for (const it of items) {
    if (!it || !it.id) continue;
    byId.set(it.id, it);
    const key = normalizeNameKey(it.name);
    if (key) {
      const bucket = byNameBuckets.get(key);
      if (bucket) bucket.push(it);
      else byNameBuckets.set(key, [it]);
    }
  }

  return {
    find(itemId: string, itemName: string): ItemLookupResult {
      const cleanId = String(itemId || '').trim();
      if (cleanId && byId.has(cleanId)) {
        return { item: byId.get(cleanId)!, matchedBy: 'ID' };
      }
      const key = normalizeNameKey(itemName);
      if (key) {
        const candidates = byNameBuckets.get(key) || [];
        // Prefer unambiguous single name match (or single active match) to avoid mismatching
        if (candidates.length === 1) {
          return { item: candidates[0], matchedBy: 'NAME' };
        }
        const activeOnly = candidates.filter((c) => c.status !== 'inactive');
        if (activeOnly.length === 1) {
          return { item: activeOnly[0], matchedBy: 'NAME' };
        }
      }
      return { item: null, matchedBy: null };
    },
  };
}

/**
 * Computes a complete, side-effect-free bulk price sync plan across ALL existing
 * `issueSessions` (with their linked `issues` docs) and ALL standalone legacy `issues` docs.
 * - Matches each issued item with its inventory item and fetches its latest Current Rate or WAC
 * - Skips unmatched items and items missing a positive rate, listing them for manual correction
 * - Never changes quantities, item IDs, departments, dates, or stock balances
 */
export function buildBulkIssuePriceSyncPlan(input: {
  items: Item[];
  sessions: IssueSession[];
  issues: Issue[];
  rateMode?: BulkPriceRateMode;
  restaurantId?: string;
  manualMappings?: Record<string, ManualSkippedItemMapping>;
  onlyMappedKeys?: string[];
}): BulkIssuePriceSyncPlan {
  const rateMode: BulkPriceRateMode = input.rateMode === 'WAC' ? 'WAC' : 'CURRENT_RATE';
  const manualMappings = input.manualMappings || {};
  const onlyMappedKeySet =
    input.onlyMappedKeys && input.onlyMappedKeys.length > 0
      ? new Set(input.onlyMappedKeys)
      : null;

  const lookup = buildItemLookup(input.items || []);
  const itemsById = new Map<string, Item>();
  for (const it of input.items || []) {
    if (it && it.id) itemsById.set(it.id, it);
  }

  const issuesById = new Map<string, Issue>();
  const sessionIds = new Set<string>();
  for (const iss of input.issues || []) {
    if (!iss || !iss.id) continue;
    if (input.restaurantId && iss.restaurantId && iss.restaurantId !== input.restaurantId) {
      continue;
    }
    issuesById.set(iss.id, iss);
  }
  for (const sess of input.sessions || []) {
    if (!sess || !sess.id) continue;
    if (input.restaurantId && sess.restaurantId && sess.restaurantId !== input.restaurantId) {
      continue;
    }
    sessionIds.add(sess.id);
  }

  const resolveManualOverride = (
    skippedKey: string
  ): {
    rate: number;
    matchedBy: 'MANUAL_MAP' | 'MANUAL_RATE';
    mappedItemName?: string;
  } | null => {
    const mapping = manualMappings[skippedKey];
    if (!mapping) return null;
    if (mapping.targetItemId) {
      const target = itemsById.get(mapping.targetItemId);
      if (target) {
        const res = resolveRateForMode(target, rateMode);
        if (!res.isMissing && res.rate > 0) {
          return {
            rate: res.rate,
            matchedBy: 'MANUAL_MAP',
            mappedItemName: target.name,
          };
        }
      }
    }
    if (
      typeof mapping.manualRate === 'number' &&
      Number.isFinite(mapping.manualRate) &&
      mapping.manualRate > 0
    ) {
      return {
        rate: roundIssueCurrency(mapping.manualRate),
        matchedBy: 'MANUAL_RATE',
      };
    }
    return null;
  };

  const sessionUpdates: BulkSyncSessionUpdate[] = [];
  const legacyIssueUpdates: BulkSyncLegacyIssueUpdate[] = [];
  const previewLines: BulkSyncPreviewLine[] = [];
  const affectedDepartmentsSet = new Set<string>();

  const skippedMap = new Map<
    string,
    {
      key: string;
      itemId: string;
      itemName: string;
      unit: string;
      reason: SkippedItemReason;
      reasonLabel: string;
      affectedLinesCount: number;
      totalIssuedQty: number;
      departments: Set<string>;
      issueNumbers: Set<string>;
    }
  >();

  const registerSkipped = (params: {
    itemId: string;
    itemName: string;
    unit: string;
    reason: SkippedItemReason;
    reasonLabel: string;
    qty: number;
    departmentName: string;
    issueNumber: string;
  }) => {
    const key = `${params.reason}::${params.itemId || normalizeNameKey(params.itemName)}`;
    const existing = skippedMap.get(key);
    if (existing) {
      existing.affectedLinesCount += 1;
      existing.totalIssuedQty = roundIssueQty(existing.totalIssuedQty + params.qty);
      if (params.departmentName) existing.departments.add(params.departmentName);
      if (params.issueNumber) existing.issueNumbers.add(params.issueNumber);
    } else {
      skippedMap.set(key, {
        key,
        itemId: params.itemId,
        itemName: params.itemName || 'Unknown Item',
        unit: params.unit || 'Unit',
        reason: params.reason,
        reasonLabel: params.reasonLabel,
        affectedLinesCount: 1,
        totalIssuedQty: roundIssueQty(params.qty),
        departments: new Set(params.departmentName ? [params.departmentName] : []),
        issueNumbers: new Set(params.issueNumber ? [params.issueNumber] : []),
      });
    }
  };

  let totalItemLinesScanned = 0;
  let totalUpdatedItemLines = 0;
  let alreadyUpToDateLinesCount = 0;
  let skippedLinesCount = 0;
  let previousTotalValueAllAffected = 0;
  let updatedTotalValueAllAffected = 0;

  // Track which `issues` document IDs belong to modern sessions so we never double-process them
  const linkedIssueIdsSeen = new Set<string>();

  // 1. Modern multi-item `issueSessions`
  for (const session of input.sessions || []) {
    if (!session || !session.id) continue;
    if (input.restaurantId && session.restaurantId && session.restaurantId !== input.restaurantId) {
      continue;
    }
    const origItems = Array.isArray(session.items) ? session.items : [];
    if (origItems.length === 0) continue;

    const safeSessionIssueNumber = sanitizeIssueNumber(session.issueNumber, session.id);
    const safeSessionIssueDate = sanitizeIssueDate(session.issueDate, session.createdAt);
    const safeDeptId = String(session.departmentId || '').trim();
    const safeDeptName = String(session.departmentName || 'General').trim().slice(0, 120) || 'General';

    // Track linked issue IDs even if session metadata needs repair so we don't double-process them
    for (const line of origItems) {
      if (line?.issueRecordId) {
        linkedIssueIdsSeen.add(line.issueRecordId);
      }
    }

    if (!safeDeptId || origItems.length > 50) {
      skippedLinesCount += origItems.length;
      const metaReason = !safeDeptId
        ? 'Missing department ID on historical record'
        : `Session has ${origItems.length} items (exceeds 50-item audit limit)`;
      registerSkipped({
        itemId: session.id,
        itemName: `Record #${safeSessionIssueNumber}`,
        unit: 'Record',
        reason: 'INVALID_RECORD_METADATA',
        reasonLabel: metaReason,
        qty: origItems.length,
        departmentName: safeDeptName,
        issueNumber: safeSessionIssueNumber,
      });
      continue;
    }

    const updatedItems: IssueSessionItem[] = [];
    const itemDeltas: IssueCorrectionItemDelta[] = [];
    const linkedIssueUpdates: BulkSyncLinkedIssueUpdate[] = [];
    let sessionChangedCount = 0;
    let prevSessionTotal = 0;
    let nextSessionTotal = 0;

    for (let i = 0; i < origItems.length; i += 1) {
      const line = origItems[i];
      totalItemLinesScanned += 1;
      const qty = roundIssueQty(Number(line.quantity) || 0);
      const prevRate = roundIssueCurrency(Number(line.rate) || 0);
      const prevValue = roundIssueCurrency(qty * prevRate);
      const baseRate = getOriginalBaselineRate(session, line, i);
      const baseValue = getOriginalBaselineValue(session, line, i);

      prevSessionTotal += prevValue;

      const { item: master, matchedBy } = lookup.find(line.itemId, line.itemName);
      const notFoundKey = `NOT_FOUND_IN_INVENTORY::${line.itemId || normalizeNameKey(line.itemName)}`;
      const missingRateKey = master ? `MISSING_CURRENT_RATE::${master.id}` : '';

      let newRate: number | null = null;
      let effectiveMatch: 'ID' | 'NAME' | 'MANUAL_MAP' | 'MANUAL_RATE' | null = null;
      let mappedItemName: string | undefined;
      let activeKey: string | null = null;

      if (!master || !matchedBy) {
        activeKey = notFoundKey;
        const override = resolveManualOverride(notFoundKey);
        if (override) {
          newRate = override.rate;
          effectiveMatch = override.matchedBy;
          mappedItemName = override.mappedItemName;
        } else {
          skippedLinesCount += 1;
          registerSkipped({
            itemId: line.itemId,
            itemName: line.itemName,
            unit: line.unit,
            reason: 'NOT_FOUND_IN_INVENTORY',
            reasonLabel: 'No matching item found in Current Stock',
            qty,
            departmentName: safeDeptName,
            issueNumber: safeSessionIssueNumber,
          });
        }
      } else {
        const resolved = resolveRateForMode(master, rateMode);
        if (resolved.isMissing) {
          activeKey = missingRateKey;
          const override = resolveManualOverride(missingRateKey);
          if (override) {
            newRate = override.rate;
            effectiveMatch = override.matchedBy;
            mappedItemName = override.mappedItemName;
          } else {
            skippedLinesCount += 1;
            registerSkipped({
              itemId: master.id,
              itemName: line.itemName || master.name,
              unit: line.unit || master.unit,
              reason: 'MISSING_CURRENT_RATE',
              reasonLabel: resolved.reasonLabel,
              qty,
              departmentName: safeDeptName,
              issueNumber: safeSessionIssueNumber,
            });
          }
        } else {
          newRate = resolved.rate;
          effectiveMatch = matchedBy;
        }
      }

      if (
        newRate === null ||
        !effectiveMatch ||
        (onlyMappedKeySet && (!activeKey || !onlyMappedKeySet.has(activeKey)))
      ) {
        updatedItems.push({ ...line });
        nextSessionTotal += prevValue;
        itemDeltas.push({
          lineIndex: i,
          originalItemId: line.itemId,
          originalItemName: line.itemName,
          originalUnit: line.unit,
          originalQuantity: qty,
          originalRate: prevRate,
          originalValue: prevValue,
          updatedItemId: line.itemId,
          updatedItemName: line.itemName,
          updatedUnit: line.unit,
          updatedQuantity: qty,
          updatedRate: prevRate,
          updatedValue: prevValue,
          itemChanged: false,
          quantityDelta: 0,
          ...(line.issueRecordId ? { issueRecordId: line.issueRecordId } : {}),
        });
        continue;
      }

      const newValue = roundIssueCurrency(qty * newRate);

      if (Math.abs(newRate - prevRate) <= 0.0001) {
        alreadyUpToDateLinesCount += 1;
        updatedItems.push({ ...line });
        nextSessionTotal += prevValue;
        itemDeltas.push({
          lineIndex: i,
          originalItemId: line.itemId,
          originalItemName: line.itemName,
          originalUnit: line.unit,
          originalQuantity: qty,
          originalRate: prevRate,
          originalValue: prevValue,
          updatedItemId: line.itemId,
          updatedItemName: line.itemName,
          updatedUnit: line.unit,
          updatedQuantity: qty,
          updatedRate: prevRate,
          updatedValue: prevValue,
          itemChanged: false,
          quantityDelta: 0,
          ...(line.issueRecordId ? { issueRecordId: line.issueRecordId } : {}),
        });
        continue;
      }

      // Line needs price update
      sessionChangedCount += 1;
      totalUpdatedItemLines += 1;
      nextSessionTotal += newValue;

      updatedItems.push({
        ...line,
        quantity: qty,
        rate: newRate,
        value: newValue,
        originalRate: baseRate,
        originalValue: baseValue,
      });

      itemDeltas.push({
        lineIndex: i,
        originalItemId: line.itemId,
        originalItemName: line.itemName,
        originalUnit: line.unit,
        originalQuantity: qty,
        originalRate: prevRate,
        originalValue: prevValue,
        updatedItemId: line.itemId,
        updatedItemName: line.itemName,
        updatedUnit: line.unit,
        updatedQuantity: qty,
        updatedRate: newRate,
        updatedValue: newValue,
        itemChanged: false,
        quantityDelta: 0,
        ...(line.issueRecordId ? { issueRecordId: line.issueRecordId } : {}),
      });

      previewLines.push({
        recordId: session.id,
        issueNumber: safeSessionIssueNumber,
        issueDate: safeSessionIssueDate,
        departmentName: safeDeptName,
        isLegacy: false,
        itemId: line.itemId,
        itemName: line.itemName,
        unit: line.unit,
        quantity: qty,
        previousRate: prevRate,
        newRate,
        previousValue: prevValue,
        newValue,
        valueDelta: roundIssueCurrency(newValue - prevValue),
        matchedBy: effectiveMatch,
        ...(mappedItemName ? { mappedItemName } : {}),
      });

      if (line.issueRecordId && issuesById.has(line.issueRecordId)) {
        const linked = issuesById.get(line.issueRecordId)!;
        linkedIssueUpdates.push({
          issueId: linked.id,
          previousEditCount: getSafeEditCount(linked.editCount),
          hasOriginalRate: typeof linked.originalRate === 'number' && Number.isFinite(linked.originalRate),
          hasOriginalValue: typeof linked.originalValue === 'number' && Number.isFinite(linked.originalValue),
          originalBaselineRate: baseRate,
          originalBaselineValue: baseValue,
          newRate,
          newValue,
        });
      }
    }

    if (sessionChangedCount > 0) {
      const prevTot = roundIssueCurrency(prevSessionTotal);
      const nextTot = roundIssueCurrency(nextSessionTotal);
      previousTotalValueAllAffected += prevTot;
      updatedTotalValueAllAffected += nextTot;
      affectedDepartmentsSet.add(safeDeptName);

      sessionUpdates.push({
        session,
        issueNumber: safeSessionIssueNumber,
        issueDate: safeSessionIssueDate,
        departmentId: safeDeptId,
        departmentName: safeDeptName,
        previousEditCount: getSafeEditCount(session.editCount),
        hasOriginalSnapshot:
          Boolean(session.originalSnapshot) && typeof session.originalSnapshot === 'object',
        updatedItems,
        previousTotalValue: prevTot,
        newTotalValue: nextTot,
        totalValueDelta: roundIssueCurrency(nextTot - prevTot),
        changedLineCount: sessionChangedCount,
        itemDeltas,
        linkedIssueUpdates,
      });
    }
  }

  // 2. Standalone legacy `issues` records (not owned by any existing `issueSessions` doc)
  let totalLegacyRecordsScanned = 0;
  for (const iss of input.issues || []) {
    if (!iss || !iss.id) continue;
    if (input.restaurantId && iss.restaurantId && iss.restaurantId !== input.restaurantId) {
      continue;
    }
    if (iss.sessionId && sessionIds.has(iss.sessionId)) continue;
    if (linkedIssueIdsSeen.has(iss.id)) continue;

    totalLegacyRecordsScanned += 1;
    totalItemLinesScanned += 1;

    const issueNumber = sanitizeIssueNumber(iss.issueNumber, iss.id);
    const issueDate = sanitizeIssueDate(iss.issueDate, iss.createdAt);
    const safeDeptId = String(iss.departmentId || '').trim();
    const safeDeptName = String(iss.departmentName || 'General').trim().slice(0, 120) || 'General';
    const qty = roundIssueQty(Number(iss.quantity) || 0);

    if (!safeDeptId) {
      skippedLinesCount += 1;
      registerSkipped({
        itemId: iss.id,
        itemName: iss.itemName || `Legacy #${issueNumber}`,
        unit: iss.unit || 'Unit',
        reason: 'INVALID_RECORD_METADATA',
        reasonLabel: 'Missing department ID on legacy issue record',
        qty,
        departmentName: safeDeptName,
        issueNumber,
      });
      continue;
    }

    const prevRate = roundIssueCurrency(Number(iss.rate) || 0);
    const prevValue = roundIssueCurrency(qty * prevRate);
    const hasOriginalRate = typeof iss.originalRate === 'number' && Number.isFinite(iss.originalRate);
    const hasOriginalValue = typeof iss.originalValue === 'number' && Number.isFinite(iss.originalValue);
    const baseRate = hasOriginalRate ? roundIssueCurrency(iss.originalRate!) : prevRate;
    const baseValue = hasOriginalValue
      ? roundIssueCurrency(iss.originalValue!)
      : roundIssueCurrency(qty * baseRate);

    const { item: master, matchedBy } = lookup.find(iss.itemId, iss.itemName);
    const notFoundKey = `NOT_FOUND_IN_INVENTORY::${iss.itemId || normalizeNameKey(iss.itemName)}`;
    const missingRateKey = master ? `MISSING_CURRENT_RATE::${master.id}` : '';

    let newRate: number | null = null;
    let effectiveMatch: 'ID' | 'NAME' | 'MANUAL_MAP' | 'MANUAL_RATE' | null = null;
    let mappedItemName: string | undefined;
    let activeKey: string | null = null;

    if (!master || !matchedBy) {
      activeKey = notFoundKey;
      const override = resolveManualOverride(notFoundKey);
      if (override) {
        newRate = override.rate;
        effectiveMatch = override.matchedBy;
        mappedItemName = override.mappedItemName;
      } else {
        skippedLinesCount += 1;
        registerSkipped({
          itemId: iss.itemId,
          itemName: iss.itemName,
          unit: iss.unit,
          reason: 'NOT_FOUND_IN_INVENTORY',
          reasonLabel: 'No matching item found in Current Stock',
          qty,
          departmentName: safeDeptName,
          issueNumber,
        });
        continue;
      }
    } else {
      const resolved = resolveRateForMode(master, rateMode);
      if (resolved.isMissing) {
        activeKey = missingRateKey;
        const override = resolveManualOverride(missingRateKey);
        if (override) {
          newRate = override.rate;
          effectiveMatch = override.matchedBy;
          mappedItemName = override.mappedItemName;
        } else {
          skippedLinesCount += 1;
          registerSkipped({
            itemId: master.id,
            itemName: iss.itemName || master.name,
            unit: iss.unit || master.unit,
            reason: 'MISSING_CURRENT_RATE',
            reasonLabel: resolved.reasonLabel,
            qty,
            departmentName: safeDeptName,
            issueNumber,
          });
          continue;
        }
      } else {
        newRate = resolved.rate;
        effectiveMatch = matchedBy;
      }
    }

    if (
      newRate === null ||
      !effectiveMatch ||
      (onlyMappedKeySet && (!activeKey || !onlyMappedKeySet.has(activeKey)))
    ) {
      continue;
    }

    const newValue = roundIssueCurrency(qty * newRate);

    if (Math.abs(newRate - prevRate) <= 0.0001) {
      alreadyUpToDateLinesCount += 1;
      continue;
    }

    totalUpdatedItemLines += 1;
    previousTotalValueAllAffected += prevValue;
    updatedTotalValueAllAffected += newValue;
    affectedDepartmentsSet.add(safeDeptName);

    const beforeItem: IssueSessionItem = {
      itemId: iss.itemId,
      itemName: iss.itemName,
      unit: iss.unit || 'Unit',
      quantity: qty,
      rate: prevRate,
      value: prevValue,
      ...(hasOriginalRate ? { originalRate: iss.originalRate } : {}),
      ...(hasOriginalValue ? { originalValue: iss.originalValue } : {}),
      issueRecordId: iss.id,
    };
    const afterItem: IssueSessionItem = {
      ...beforeItem,
      rate: newRate,
      value: newValue,
      originalRate: baseRate,
      originalValue: baseValue,
    };

    legacyIssueUpdates.push({
      issue: iss,
      issueNumber,
      issueDate,
      departmentId: safeDeptId,
      departmentName: safeDeptName,
      previousEditCount: getSafeEditCount(iss.editCount),
      hasOriginalRate,
      hasOriginalValue,
      previousRate: prevRate,
      newRate,
      previousValue: prevValue,
      newValue,
      originalBaselineRate: baseRate,
      originalBaselineValue: baseValue,
      sessionItemBefore: beforeItem,
      sessionItemAfter: afterItem,
      itemDelta: {
        lineIndex: 0,
        originalItemId: iss.itemId,
        originalItemName: iss.itemName,
        originalUnit: iss.unit || 'Unit',
        originalQuantity: qty,
        originalRate: prevRate,
        originalValue: prevValue,
        updatedItemId: iss.itemId,
        updatedItemName: iss.itemName,
        updatedUnit: iss.unit || 'Unit',
        updatedQuantity: qty,
        updatedRate: newRate,
        updatedValue: newValue,
        itemChanged: false,
        quantityDelta: 0,
        issueRecordId: iss.id,
      },
    });

    previewLines.push({
      recordId: `legacy_${iss.id}`,
      issueNumber,
      issueDate,
      departmentName: safeDeptName,
      isLegacy: true,
      itemId: iss.itemId,
      itemName: iss.itemName,
      unit: iss.unit || 'Unit',
      quantity: qty,
      previousRate: prevRate,
      newRate,
      previousValue: prevValue,
      newValue,
      valueDelta: roundIssueCurrency(newValue - prevValue),
      matchedBy: effectiveMatch,
      ...(mappedItemName ? { mappedItemName } : {}),
    });
  }

  const affectedDepartments = Array.from(affectedDepartmentsSet).sort((a, b) =>
    a.localeCompare(b)
  );
  const skippedItems: BulkSyncSkippedItemSummary[] = Array.from(skippedMap.values())
    .map((entry) => ({
      key: entry.key,
      itemId: entry.itemId,
      itemName: entry.itemName,
      unit: entry.unit,
      reason: entry.reason,
      reasonLabel: entry.reasonLabel,
      affectedLinesCount: entry.affectedLinesCount,
      totalIssuedQty: entry.totalIssuedQty,
      departments: Array.from(entry.departments).sort((a, b) => a.localeCompare(b)),
      issueNumbers: Array.from(entry.issueNumbers).slice(0, 12),
    }))
    .sort((a, b) => b.affectedLinesCount - a.affectedLinesCount);

  const prevTotal = roundIssueCurrency(previousTotalValueAllAffected);
  const nextTotal = roundIssueCurrency(updatedTotalValueAllAffected);

  return {
    rateMode,
    affectedDepartments,
    sessionUpdates,
    legacyIssueUpdates,
    previewLines: previewLines.sort((a, b) => b.issueDate.localeCompare(a.issueDate)),
    skippedItems,
    summary: {
      totalRecordsScanned: (input.sessions?.length || 0) + totalLegacyRecordsScanned,
      totalItemLinesScanned,
      affectedSessionsCount: sessionUpdates.length,
      affectedLegacyIssuesCount: legacyIssueUpdates.length,
      totalAffectedRecords: sessionUpdates.length + legacyIssueUpdates.length,
      totalUpdatedItemLines,
      alreadyUpToDateLinesCount,
      skippedLinesCount,
      uniqueSkippedItemsCount: skippedItems.length,
      affectedDepartmentsCount: affectedDepartments.length,
      previousTotalValue: prevTotal,
      updatedTotalValue: nextTotal,
      totalValueDelta: roundIssueCurrency(nextTotal - prevTotal),
    },
  };
}

/**
 * Groups immutable `issueCorrections` created by bulk current-rate sync runs
 * (`idempotencyKey` starting with `bulksync_`) into crisp chronological run summaries.
 */
export function groupBulkPriceCorrectionRuns(
  corrections: IssueCorrectionRecord[]
): BulkPriceRunHistoryEntry[] {
  const runs = new Map<string, BulkPriceRunHistoryEntry>();

  for (const rec of corrections || []) {
    if (!rec.idempotencyKey || !rec.idempotencyKey.startsWith('bulksync_')) continue;
    const parts = rec.idempotencyKey.split('_');
    // Format: bulksync_<runId>_<index>
    const runId = parts.length >= 2 ? parts[1] : rec.idempotencyKey;

    const changedLines = (rec.itemDeltas || []).filter(
      (d) => Math.abs((Number(d.updatedRate) || 0) - (Number(d.originalRate) || 0)) > 0.0001
    ).length;
    const prevVal = Number(rec.originalTotalValue) || 0;
    const nextVal = Number(rec.updatedTotalValue) || 0;
    const modeLabel = (rec.correctionReason || '').toLowerCase().includes('weighted average')
      ? 'WAC'
      : 'Current Rate';

    const existing = runs.get(runId);
    if (existing) {
      existing.recordsUpdated += 1;
      existing.itemLinesUpdated += changedLines;
      existing.previousTotalValue = roundIssueCurrency(existing.previousTotalValue + prevVal);
      existing.updatedTotalValue = roundIssueCurrency(existing.updatedTotalValue + nextVal);
      existing.totalValueDelta = roundIssueCurrency(
        existing.updatedTotalValue - existing.previousTotalValue
      );
      if ((rec.createdAt || '') > existing.createdAt) {
        existing.createdAt = rec.createdAt;
      }
    } else {
      runs.set(runId, {
        runId,
        createdAt: rec.createdAt,
        editedByName: rec.editedByName,
        editedByRole: rec.editedByRole,
        rateModeLabel: modeLabel,
        recordsUpdated: 1,
        itemLinesUpdated: changedLines,
        previousTotalValue: roundIssueCurrency(prevVal),
        updatedTotalValue: roundIssueCurrency(nextVal),
        totalValueDelta: roundIssueCurrency(nextVal - prevVal),
        reason: rec.correctionReason,
      });
    }
  }

  return Array.from(runs.values()).sort((a, b) =>
    (b.createdAt || '').localeCompare(a.createdAt || '')
  );
}
