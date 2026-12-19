import { collection, doc, getDocs, writeBatch } from 'firebase/firestore';
import { db } from '../firebase/config';
import { handleFirestoreError, OperationType } from '../firebase/errorHandler';
import type {
  AuditLog,
  Issue,
  IssueCorrectionRecord,
  IssueSession,
  Item,
  UserRole,
} from '../types';
import {
  buildDeterministicIssueCorrectionId,
  canUserEditIssuedPrice,
} from '../utils/issueCorrection';
import {
  buildBulkIssuePriceSyncPlan,
  type BulkIssuePriceSyncPlan,
  type BulkPriceRateMode,
  type ManualSkippedItemMapping,
} from '../utils/bulkIssuePriceSync';

/**
 * Smaller batch size (~15 records / 45 ops max) keeps each atomic commit fast,
 * well inside Firestore rules cross-document lookup budgets, and produces smooth progress
 * indicators even for 200+ historical issue records.
 */
const MAX_OPS_PER_BATCH = 45;

const VALID_ROLES: UserRole[] = ['OWNER', 'MANAGER', 'STOREKEEPER', 'DEPARTMENT_STAFF'];

function generateRunId(): string {
  const ts = Date.now().toString(36);
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${ts}${rand}`;
}

/**
 * Recursively removes `undefined` object properties so Firestore `writeBatch`
 * never throws when preserving legacy items with optional fields.
 */
function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

function getReadableErrorMessage(err: unknown): string {
  if (!err) return 'Unknown Firestore error';
  if (err instanceof Error) {
    try {
      const parsed = JSON.parse(err.message);
      if (parsed && typeof parsed.error === 'string') return parsed.error;
    } catch {
      // plain error message
    }
    return err.message;
  }
  return String(err);
}

export interface BulkIssuePricePreviewResult {
  items: Item[];
  sessions: IssueSession[];
  issues: Issue[];
  plan: BulkIssuePriceSyncPlan;
  loadedAt: string;
}

/**
 * Fetches ALL inventory items, ALL `issueSessions`, and ALL `issues` for a restaurant
 * directly from Firestore (no UI `limit(300)` truncation) and computes a bulk price sync plan.
 */
export async function previewAllIssuedPricesSync(
  restaurantId: string,
  rateMode: BulkPriceRateMode = 'CURRENT_RATE',
  manualMappings?: Record<string, ManualSkippedItemMapping>
): Promise<BulkIssuePricePreviewResult> {
  if (!restaurantId) {
    throw new Error('Restaurant ID is required.');
  }

  try {
    const [itemsSnap, sessionsSnap, issuesSnap] = await Promise.all([
      getDocs(collection(db, 'restaurants', restaurantId, 'items')),
      getDocs(collection(db, 'restaurants', restaurantId, 'issueSessions')),
      getDocs(collection(db, 'restaurants', restaurantId, 'issues')),
    ]);

    const items = itemsSnap.docs.map((d) => ({ ...(d.data() as Item), id: d.id }));
    const sessions = sessionsSnap.docs.map((d) => ({ ...(d.data() as IssueSession), id: d.id }));
    const issues = issuesSnap.docs.map((d) => ({ ...(d.data() as Issue), id: d.id }));

    const plan = buildBulkIssuePriceSyncPlan({
      items,
      sessions,
      issues,
      rateMode,
      restaurantId,
      manualMappings,
    });

    return {
      items,
      sessions,
      issues,
      plan,
      loadedAt: new Date().toISOString(),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `restaurants/${restaurantId}/issueSessions`);
  }
}

export interface BulkSyncFailedRecordDetail {
  recordId: string;
  issueNumber: string;
  isLegacy: boolean;
  path: string;
  error: string;
}

export interface ExecuteBulkIssuePriceSyncInput {
  plan: BulkIssuePriceSyncPlan;
  actorUid: string;
  actorName: string;
  actorRole: UserRole;
  hasManageInventoryPermission: boolean;
  onProgress?: (completedRecords: number, totalRecords: number) => void;
}

export interface ExecuteBulkIssuePriceSyncResult {
  runId: string;
  recordsUpdated: number;
  itemLinesUpdated: number;
  skippedLinesCount: number;
  uniqueSkippedItemsCount: number;
  previousTotalValue: number;
  updatedTotalValue: number;
  totalValueDelta: number;
  failedRecordsCount: number;
  failedRecords: BulkSyncFailedRecordDetail[];
  partialFailure: boolean;
  completedAt: string;
}

/**
 * Executes a verified bulk price-only update across ALL affected `issueSessions`
 * and standalone legacy `issues` records in small chunked Firestore batches (<= 45 ops/batch):
 * - NEVER modifies `items` stock balance or valuation fields
 * - NEVER writes to `stockTransactions` or creates duplicate `issues`/`issueSessions`
 * - Preserves `originalSnapshot` (sessions) & `originalRate`/`originalValue` (issues)
 * - Logs immutable `issueCorrections` (`correctionType: 'PRICE_ONLY'`) & summary `auditLogs`
 * - Isolates any single failing record so valid records still commit cleanly with exact error diagnostics
 */
export async function executeAllIssuedPricesSync(
  restaurantId: string,
  input: ExecuteBulkIssuePriceSyncInput
): Promise<ExecuteBulkIssuePriceSyncResult> {
  if (!restaurantId) {
    throw new Error('Restaurant ID is required.');
  }
  if (!input.actorUid || !input.actorName?.trim()) {
    throw new Error('Authenticated user identity is required to update issued prices.');
  }
  if (
    !canUserEditIssuedPrice({
      role: input.actorRole,
      hasManageInventoryPermission: input.hasManageInventoryPermission,
    })
  ) {
    throw new Error(
      'Only authorized Restaurant Owners, Managers, or staff with Inventory Management permission can run bulk price updates.'
    );
  }

  const { plan } = input;
  const totalRecords = plan.summary.totalAffectedRecords;
  if (totalRecords === 0) {
    throw new Error('All matched issued items are already up to date.');
  }

  const safeActorName = input.actorName.trim().slice(0, 100);
  const safeActorRole: UserRole = VALID_ROLES.includes(input.actorRole)
    ? input.actorRole
    : 'OWNER';
  const runId = generateRunId();
  const nowIso = new Date().toISOString();
  const modeLabel =
    plan.rateMode === 'WAC' ? 'Weighted Average Cost (WAC)' : 'Latest Current Rate';
  const correctionReason = `Bulk sync to ${modeLabel} (Run ${runId}). Updated all matched issued prices; stock quantities unchanged.`.slice(
    0,
    400
  );

  interface WriteGroup {
    recordId: string;
    issueNumber: string;
    isLegacy: boolean;
    changedLineCount: number;
    previousTotalValue: number;
    updatedTotalValue: number;
    targetPath: string;
    opsCount: number;
    apply: (batch: ReturnType<typeof writeBatch>) => void;
  }

  const groups: WriteGroup[] = [];
  let recordSeq = 0;

  // 1. Modern `issueSessions` + their linked `issues` + immutable `issueCorrections`
  for (const sessUpd of plan.sessionUpdates) {
    const seq = recordSeq++;
    const idempotencyKey = `bulksync_${runId}_${seq}`;
    const correctionId = buildDeterministicIssueCorrectionId(sessUpd.session.id, idempotencyKey);
    const sessionRef = doc(db, 'restaurants', restaurantId, 'issueSessions', sessUpd.session.id);
    const correctionRef = doc(db, 'restaurants', restaurantId, 'issueCorrections', correctionId);
    const opsCount = 2 + sessUpd.linkedIssueUpdates.length;

    const cleanOrigItems = stripUndefinedDeep(sessUpd.session.items);
    const cleanUpdatedItems = stripUndefinedDeep(sessUpd.updatedItems);
    const cleanItemDeltas = stripUndefinedDeep(sessUpd.itemDeltas);

    groups.push({
      recordId: sessUpd.session.id,
      issueNumber: sessUpd.issueNumber,
      isLegacy: false,
      changedLineCount: sessUpd.changedLineCount,
      previousTotalValue: sessUpd.previousTotalValue,
      updatedTotalValue: sessUpd.newTotalValue,
      targetPath: `restaurants/${restaurantId}/issueSessions/${sessUpd.session.id} (+ issueCorrections/${correctionId})`,
      opsCount,
      apply: (batch) => {
        for (const linked of sessUpd.linkedIssueUpdates) {
          const linkedRef = doc(db, 'restaurants', restaurantId, 'issues', linked.issueId);
          const linkedPayload: Record<string, unknown> = {
            rate: linked.newRate,
            value: linked.newValue,
            editCount: linked.previousEditCount + 1,
            lastEditedAt: nowIso,
            lastEditedByUid: input.actorUid,
            lastEditedByName: safeActorName,
            lastEditReason: correctionReason,
            updatedAt: nowIso,
          };
          if (!linked.hasOriginalRate) {
            linkedPayload.originalRate = linked.originalBaselineRate;
          }
          if (!linked.hasOriginalValue) {
            linkedPayload.originalValue = linked.originalBaselineValue;
          }
          batch.update(linkedRef, linkedPayload);
        }

        const sessionPayload: Record<string, unknown> = {
          items: cleanUpdatedItems,
          totalValue: sessUpd.newTotalValue,
          editCount: sessUpd.previousEditCount + 1,
          lastEditedAt: nowIso,
          lastEditedByUid: input.actorUid,
          lastEditedByName: safeActorName,
          lastEditReason: correctionReason,
          updatedAt: nowIso,
        };
        if (!sessUpd.hasOriginalSnapshot) {
          sessionPayload.originalSnapshot = stripUndefinedDeep({
            issueDate: sessUpd.issueDate,
            departmentId: sessUpd.departmentId,
            departmentName: sessUpd.departmentName,
            notes: sessUpd.session.notes || '',
            items: cleanOrigItems,
            totalValue: sessUpd.previousTotalValue,
            capturedAt: nowIso,
          });
        }
        batch.update(sessionRef, sessionPayload);

        const correctionRecord: IssueCorrectionRecord = stripUndefinedDeep({
          id: correctionId,
          restaurantId,
          issueSessionId: sessUpd.session.id,
          issueNumber: sessUpd.issueNumber,
          isLegacyIssue: false,
          correctionType: 'PRICE_ONLY',
          originalDepartmentId: sessUpd.departmentId,
          originalDepartmentName: sessUpd.departmentName,
          updatedDepartmentId: sessUpd.departmentId,
          updatedDepartmentName: sessUpd.departmentName,
          originalIssueDate: sessUpd.issueDate,
          updatedIssueDate: sessUpd.issueDate,
          originalNotes: sessUpd.session.notes || '',
          updatedNotes: sessUpd.session.notes || '',
          originalItems: cleanOrigItems,
          updatedItems: cleanUpdatedItems,
          originalTotalValue: sessUpd.previousTotalValue,
          updatedTotalValue: sessUpd.newTotalValue,
          itemDeltas: cleanItemDeltas,
          stockAdjustments: [],
          stockAdjusted: false,
          stockTransactionIds: [],
          hadHistoricalOrSignedWarning: false,
          warningReasons: [],
          correctionReason,
          editedByUid: input.actorUid,
          editedByName: safeActorName,
          editedByRole: safeActorRole,
          idempotencyKey,
          createdAt: nowIso,
        });
        batch.set(correctionRef, correctionRecord);
      },
    });
  }

  // 2. Standalone legacy `issues` + immutable `issueCorrections`
  for (const legUpd of plan.legacyIssueUpdates) {
    const seq = recordSeq++;
    const legacySessionId = `legacy_${legUpd.issue.id}`;
    const idempotencyKey = `bulksync_${runId}_${seq}`;
    const correctionId = buildDeterministicIssueCorrectionId(legacySessionId, idempotencyKey);
    const issueRef = doc(db, 'restaurants', restaurantId, 'issues', legUpd.issue.id);
    const correctionRef = doc(db, 'restaurants', restaurantId, 'issueCorrections', correctionId);

    const cleanBefore = stripUndefinedDeep(legUpd.sessionItemBefore);
    const cleanAfter = stripUndefinedDeep(legUpd.sessionItemAfter);
    const cleanDelta = stripUndefinedDeep(legUpd.itemDelta);

    groups.push({
      recordId: legUpd.issue.id,
      issueNumber: legUpd.issueNumber,
      isLegacy: true,
      changedLineCount: 1,
      previousTotalValue: legUpd.previousValue,
      updatedTotalValue: legUpd.newValue,
      targetPath: `restaurants/${restaurantId}/issues/${legUpd.issue.id} (+ issueCorrections/${correctionId})`,
      opsCount: 2,
      apply: (batch) => {
        const legacyPayload: Record<string, unknown> = {
          rate: legUpd.newRate,
          value: legUpd.newValue,
          editCount: legUpd.previousEditCount + 1,
          lastEditedAt: nowIso,
          lastEditedByUid: input.actorUid,
          lastEditedByName: safeActorName,
          lastEditReason: correctionReason,
          updatedAt: nowIso,
        };
        if (!legUpd.hasOriginalRate) {
          legacyPayload.originalRate = legUpd.originalBaselineRate;
        }
        if (!legUpd.hasOriginalValue) {
          legacyPayload.originalValue = legUpd.originalBaselineValue;
        }
        batch.update(issueRef, legacyPayload);

        const correctionRecord: IssueCorrectionRecord = stripUndefinedDeep({
          id: correctionId,
          restaurantId,
          issueSessionId: legacySessionId,
          issueNumber: legUpd.issueNumber,
          isLegacyIssue: true,
          legacyIssueId: legUpd.issue.id,
          correctionType: 'PRICE_ONLY',
          originalDepartmentId: legUpd.departmentId,
          originalDepartmentName: legUpd.departmentName,
          updatedDepartmentId: legUpd.departmentId,
          updatedDepartmentName: legUpd.departmentName,
          originalIssueDate: legUpd.issueDate,
          updatedIssueDate: legUpd.issueDate,
          originalNotes: legUpd.issue.notes || '',
          updatedNotes: legUpd.issue.notes || '',
          originalItems: [cleanBefore],
          updatedItems: [cleanAfter],
          originalTotalValue: legUpd.previousValue,
          updatedTotalValue: legUpd.newValue,
          itemDeltas: [cleanDelta],
          stockAdjustments: [],
          stockAdjusted: false,
          stockTransactionIds: [],
          hadHistoricalOrSignedWarning: false,
          warningReasons: [],
          correctionReason,
          editedByUid: input.actorUid,
          editedByName: safeActorName,
          editedByRole: safeActorRole,
          idempotencyKey,
          createdAt: nowIso,
        });
        batch.set(correctionRef, correctionRecord);
      },
    });
  }

  // Group records into small safe batches
  const chunks: WriteGroup[][] = [];
  let currentChunk: WriteGroup[] = [];
  let currentOps = 0;

  for (const grp of groups) {
    if (currentChunk.length > 0 && currentOps + grp.opsCount > MAX_OPS_PER_BATCH) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentOps = 0;
    }
    currentChunk.push(grp);
    currentOps += grp.opsCount;
  }
  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  let committedRecords = 0;
  let committedLines = 0;
  let committedPrevTotal = 0;
  let committedNewTotal = 0;
  let processedRecords = 0;
  const failedRecords: BulkSyncFailedRecordDetail[] = [];

  for (const chunk of chunks) {
    try {
      const batch = writeBatch(db);
      for (const grp of chunk) {
        grp.apply(batch);
      }
      await batch.commit();
      for (const grp of chunk) {
        committedRecords += 1;
        committedLines += grp.changedLineCount;
        committedPrevTotal += grp.previousTotalValue;
        committedNewTotal += grp.updatedTotalValue;
      }
      processedRecords += chunk.length;
      input.onProgress?.(processedRecords, totalRecords);
    } catch {
      // Fallback: isolate the exact failing record(s) in this chunk so healthy records still succeed
      for (const grp of chunk) {
        try {
          const singleBatch = writeBatch(db);
          grp.apply(singleBatch);
          await singleBatch.commit();
          committedRecords += 1;
          committedLines += grp.changedLineCount;
          committedPrevTotal += grp.previousTotalValue;
          committedNewTotal += grp.updatedTotalValue;
        } catch (singleErr) {
          failedRecords.push({
            recordId: grp.recordId,
            issueNumber: grp.issueNumber,
            isLegacy: grp.isLegacy,
            path: grp.targetPath,
            error: getReadableErrorMessage(singleErr),
          });
        } finally {
          processedRecords += 1;
          input.onProgress?.(processedRecords, totalRecords);
        }
      }
    }
  }

  // If zero records succeeded, surface the exact failing document path & real Firestore error
  if (committedRecords === 0 && failedRecords.length > 0) {
    const first = failedRecords[0];
    handleFirestoreError(
      new Error(
        `Bulk price update failed for ${failedRecords.length} record(s). First failure on #${first.issueNumber}: ${first.error}`
      ),
      OperationType.WRITE,
      first.path
    );
  }

  // Write summary AuditLog for committed updates (best-effort so committed records are never misrepresented as failed)
  try {
    const auditRef = doc(collection(db, 'restaurants', restaurantId, 'auditLogs'));
    const auditRecord: AuditLog = {
      id: auditRef.id,
      actorUid: input.actorUid,
      actorName: safeActorName,
      actorRole: safeActorRole,
      action: 'BULK_ISSUE_PRICE_SYNC_CURRENT_RATE',
      entity: 'IssueCorrection',
      entityId: runId,
      details: `Bulk updated ${committedLines} issued item lines across ${committedRecords} issue records (${plan.summary.affectedDepartmentsCount} departments) to ${modeLabel}. Total value: ${committedPrevTotal.toFixed(2)} -> ${committedNewTotal.toFixed(2)}. Skipped ${plan.summary.skippedLinesCount} lines (${plan.summary.uniqueSkippedItemsCount} items missing rate/match).${failedRecords.length > 0 ? ` Failed: ${failedRecords.length} record(s).` : ''} No stock or quantity changes.`,
      restaurantId,
      createdAt: nowIso,
    };
    const auditBatch = writeBatch(db);
    auditBatch.set(auditRef, auditRecord);
    await auditBatch.commit();
  } catch (auditErr) {
    console.warn('Bulk price sync committed, but summary auditLog write failed:', auditErr);
  }

  const roundedPrev = Math.round(committedPrevTotal * 100) / 100;
  const roundedNext = Math.round(committedNewTotal * 100) / 100;

  return {
    runId,
    recordsUpdated: committedRecords,
    itemLinesUpdated: committedLines,
    skippedLinesCount: plan.summary.skippedLinesCount,
    uniqueSkippedItemsCount: plan.summary.uniqueSkippedItemsCount,
    previousTotalValue: roundedPrev,
    updatedTotalValue: roundedNext,
    totalValueDelta: Math.round((roundedNext - roundedPrev) * 100) / 100,
    failedRecordsCount: failedRecords.length,
    failedRecords,
    partialFailure: failedRecords.length > 0,
    completedAt: nowIso,
  };
}
