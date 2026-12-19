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
} from '../utils/bulkIssuePriceSync';

const MAX_OPS_PER_BATCH = 400;

function generateRunId(): string {
  const ts = Date.now().toString(36);
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${ts}${rand}`;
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
  rateMode: BulkPriceRateMode = 'CURRENT_RATE'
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
  completedAt: string;
}

/**
 * Executes a verified bulk price-only update across ALL affected `issueSessions`
 * and standalone legacy `issues` records in chunked Firestore batches (<= 400 ops/batch):
 * - NEVER modifies `items` stock balance or valuation fields
 * - NEVER writes to `stockTransactions` or creates duplicate `issues`/`issueSessions`
 * - Preserves `originalSnapshot` (sessions) & `originalRate`/`originalValue` (issues)
 * - Logs immutable `issueCorrections` (`correctionType: 'PRICE_ONLY'`) & summary `auditLogs`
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
  const runId = generateRunId();
  const nowIso = new Date().toISOString();
  const modeLabel =
    plan.rateMode === 'WAC' ? 'Weighted Average Cost (WAC)' : 'Latest Current Rate';
  const correctionReason = `Bulk sync to ${modeLabel} (Run ${runId}). Updated all matched issued prices; stock quantities unchanged.`.slice(
    0,
    400
  );

  // Build atomic per-record write groups so no single record splits across two batches
  interface WriteGroup {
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

    groups.push({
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
          items: sessUpd.updatedItems,
          totalValue: sessUpd.newTotalValue,
          editCount: Number(sessUpd.session.editCount || 0) + 1,
          lastEditedAt: nowIso,
          lastEditedByUid: input.actorUid,
          lastEditedByName: safeActorName,
          lastEditReason: correctionReason,
          updatedAt: nowIso,
        };
        if (!sessUpd.session.originalSnapshot) {
          sessionPayload.originalSnapshot = {
            issueDate: sessUpd.session.issueDate,
            departmentId: sessUpd.session.departmentId,
            departmentName: sessUpd.session.departmentName,
            notes: sessUpd.session.notes || '',
            items: sessUpd.session.items,
            totalValue: sessUpd.previousTotalValue,
            capturedAt: nowIso,
          };
        }
        batch.update(sessionRef, sessionPayload);

        const correctionRecord: IssueCorrectionRecord = {
          id: correctionId,
          restaurantId,
          issueSessionId: sessUpd.session.id,
          issueNumber: sessUpd.session.issueNumber,
          isLegacyIssue: false,
          correctionType: 'PRICE_ONLY',
          originalDepartmentId: sessUpd.session.departmentId,
          originalDepartmentName: sessUpd.session.departmentName,
          updatedDepartmentId: sessUpd.session.departmentId,
          updatedDepartmentName: sessUpd.session.departmentName,
          originalIssueDate: sessUpd.session.issueDate,
          updatedIssueDate: sessUpd.session.issueDate,
          originalNotes: sessUpd.session.notes || '',
          updatedNotes: sessUpd.session.notes || '',
          originalItems: sessUpd.session.items,
          updatedItems: sessUpd.updatedItems,
          originalTotalValue: sessUpd.previousTotalValue,
          updatedTotalValue: sessUpd.newTotalValue,
          itemDeltas: sessUpd.itemDeltas,
          stockAdjustments: [],
          stockAdjusted: false,
          stockTransactionIds: [],
          hadHistoricalOrSignedWarning: false,
          warningReasons: [],
          correctionReason,
          editedByUid: input.actorUid,
          editedByName: safeActorName,
          editedByRole: input.actorRole,
          idempotencyKey,
          createdAt: nowIso,
        };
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

    groups.push({
      opsCount: 2,
      apply: (batch) => {
        const legacyPayload: Record<string, unknown> = {
          rate: legUpd.newRate,
          value: legUpd.newValue,
          editCount: Number(legUpd.issue.editCount || 0) + 1,
          lastEditedAt: nowIso,
          lastEditedByUid: input.actorUid,
          lastEditedByName: safeActorName,
          lastEditReason: correctionReason,
          updatedAt: nowIso,
        };
        if (typeof legUpd.issue.originalRate !== 'number') {
          legacyPayload.originalRate = legUpd.originalBaselineRate;
        }
        if (typeof legUpd.issue.originalValue !== 'number') {
          legacyPayload.originalValue = legUpd.originalBaselineValue;
        }
        batch.update(issueRef, legacyPayload);

        const correctionRecord: IssueCorrectionRecord = {
          id: correctionId,
          restaurantId,
          issueSessionId: legacySessionId,
          issueNumber: legUpd.issueNumber,
          isLegacyIssue: true,
          legacyIssueId: legUpd.issue.id,
          correctionType: 'PRICE_ONLY',
          originalDepartmentId: legUpd.issue.departmentId,
          originalDepartmentName: legUpd.issue.departmentName,
          updatedDepartmentId: legUpd.issue.departmentId,
          updatedDepartmentName: legUpd.issue.departmentName,
          originalIssueDate: legUpd.issueDate,
          updatedIssueDate: legUpd.issueDate,
          originalNotes: legUpd.issue.notes || '',
          updatedNotes: legUpd.issue.notes || '',
          originalItems: [legUpd.sessionItemBefore],
          updatedItems: [legUpd.sessionItemAfter],
          originalTotalValue: legUpd.previousValue,
          updatedTotalValue: legUpd.newValue,
          itemDeltas: [legUpd.itemDelta],
          stockAdjustments: [],
          stockAdjusted: false,
          stockTransactionIds: [],
          hadHistoricalOrSignedWarning: false,
          warningReasons: [],
          correctionReason,
          editedByUid: input.actorUid,
          editedByName: safeActorName,
          editedByRole: input.actorRole,
          idempotencyKey,
          createdAt: nowIso,
        };
        batch.set(correctionRef, correctionRecord);
      },
    });
  }

  // 3. Single summary AuditLog entry appended to final batch
  const auditRef = doc(collection(db, 'restaurants', restaurantId, 'auditLogs'));
  const auditRecord: AuditLog = {
    id: auditRef.id,
    actorUid: input.actorUid,
    actorName: safeActorName,
    actorRole: input.actorRole,
    action: 'BULK_ISSUE_PRICE_SYNC_CURRENT_RATE',
    entity: 'IssueCorrection',
    entityId: runId,
    details: `Bulk updated ${plan.summary.totalUpdatedItemLines} issued item lines across ${totalRecords} issue records (${plan.summary.affectedDepartmentsCount} departments) to ${modeLabel}. Total value: ${plan.summary.previousTotalValue.toFixed(2)} -> ${plan.summary.updatedTotalValue.toFixed(2)}. Skipped ${plan.summary.skippedLinesCount} lines (${plan.summary.uniqueSkippedItemsCount} items missing rate/match). No stock or quantity changes.`,
    restaurantId,
    createdAt: nowIso,
  };

  try {
    let completed = 0;
    let currentBatch = writeBatch(db);
    let currentOps = 0;
    let pendingRecordsInBatch = 0;

    for (const grp of groups) {
      if (currentOps > 0 && currentOps + grp.opsCount > MAX_OPS_PER_BATCH) {
        await currentBatch.commit();
        completed += pendingRecordsInBatch;
        input.onProgress?.(completed, totalRecords);
        currentBatch = writeBatch(db);
        currentOps = 0;
        pendingRecordsInBatch = 0;
      }
      grp.apply(currentBatch);
      currentOps += grp.opsCount;
      pendingRecordsInBatch += 1;
    }

    if (currentOps + 1 > MAX_OPS_PER_BATCH) {
      await currentBatch.commit();
      completed += pendingRecordsInBatch;
      input.onProgress?.(completed, totalRecords);
      currentBatch = writeBatch(db);
      currentOps = 0;
      pendingRecordsInBatch = 0;
    }

    currentBatch.set(auditRef, auditRecord);
    await currentBatch.commit();
    completed += pendingRecordsInBatch;
    input.onProgress?.(completed, totalRecords);

    return {
      runId,
      recordsUpdated: totalRecords,
      itemLinesUpdated: plan.summary.totalUpdatedItemLines,
      skippedLinesCount: plan.summary.skippedLinesCount,
      uniqueSkippedItemsCount: plan.summary.uniqueSkippedItemsCount,
      previousTotalValue: plan.summary.previousTotalValue,
      updatedTotalValue: plan.summary.updatedTotalValue,
      totalValueDelta: plan.summary.totalValueDelta,
      completedAt: nowIso,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `restaurants/${restaurantId}/issueCorrections`);
  }
}
