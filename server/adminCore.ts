import express, { Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  fromFirestoreFields,
  isValidTenantId,
  STOQO_PRO_MONTHLY_PLAN,
} from './subscriptionCore.js';
import {
  STOQO_MONTHLY_PRICE_INR,
  STOQO_MONTHLY_CURRENCY,
  STOQO_MONTHLY_PLAN_ID,
  STOQO_MONTHLY_PLAN_NAME,
  STOQO_FREE_TRIAL_MS,
  addCalendarMonths,
  evaluateSubscriptionEntitlement,
  parseValidTimestampMs,
} from '../src/utils/subscriptionEntitlement.js';
import type {
  AdminCancelSubscriptionResponse,
  AdminDeleteRestaurantResponse,
  AdminDeletionAuditAction,
  AdminDeletionAuditLog,
  AdminDeletionPreviewResponse,
  AdminMonthlyRevenuePoint,
  AdminOverviewResponse,
  AdminPurgeRestaurantResponse,
  AdminRestoreRestaurantResponse,
  AdminTenantSummary,
  ManualPaymentMethod,
  ManualSubscriptionPayment,
} from '../src/types/index.js';

// Default bootstrap Platform Owner email used ONLY when neither STOQO_ADMIN_EMAILS
// nor STOQO_ADMIN_UIDS is explicitly configured in server environment variables.
// Always requires emailVerified === true from Firebase Identity Toolkit.
export const DEFAULT_PLATFORM_OWNER_EMAIL = 'kjass7577@gmail.com';

const ALLOWED_PAYMENT_METHODS: ReadonlySet<ManualPaymentMethod> = new Set([
  'CASH',
  'UPI',
  'BANK_TRANSFER',
  'OTHER',
]);

const ALLOWED_DURATION_MONTHS: ReadonlySet<number> = new Set([1, 3, 6, 12]);

export const ACCOUNT_DELETION_RETENTION_DAYS = 30;
const ACCOUNT_DELETION_RETENTION_MS = ACCOUNT_DELETION_RETENTION_DAYS * 24 * 60 * 60 * 1000;

// Non-financial operational subcollections eligible for post-retention purge.
// NEVER includes: subscriptions, purchases, vendorPayments, auditLogs.
const PURGEABLE_OPERATIONAL_SUBCOLLECTIONS = [
  'items',
  'departments',
  'issues',
  'issueSessions',
  'issueCounters',
  'issueDrafts',
  'emergencyIssues',
  'wastage',
  'stockCounts',
  'notifications',
  'recipes',
  'posSales',
  'whatsappMessages',
  'settings',
  'purchaseOrders',
  'vendors',
  'stockTransactions',
] as const;

function isRestaurantRecordDeleted(restaurant: Record<string, any> | null | undefined): boolean {
  if (!restaurant) return false;
  return (
    restaurant.isDeleted === true ||
    String(restaurant.accountStatus || '').toUpperCase() === 'DELETED'
  );
}

function sha256HexNode(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function buildLookupIdsForMember(member: {
  uid?: unknown;
  targetUid?: unknown;
  attachedUid?: unknown;
  email?: unknown;
  phone?: unknown;
}): string[] {
  const ids = new Set<string>();
  for (const rawUid of [member.uid, member.targetUid, member.attachedUid]) {
    if (typeof rawUid === 'string' && rawUid.trim()) {
      ids.add(`uid_${rawUid.trim()}`);
    }
  }
  if (typeof member.email === 'string' && member.email.trim()) {
    ids.add(`email_${sha256HexNode(member.email.trim().toLowerCase())}`);
  }
  if (typeof member.phone === 'string' && member.phone.trim()) {
    ids.add(`phone_${sha256HexNode(member.phone.trim())}`);
  }
  return Array.from(ids);
}

function getRazorpayBasicAuthHeader(keyId: string, keySecret: string): string {
  return 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
}

interface FirebaseAppletConfig {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseConfig(): FirebaseAppletConfig | null {
  const candidates: string[] = [path.resolve(process.cwd(), 'firebase-applet-config.json')];
  try {
    const currentFile = fileURLToPath(import.meta.url);
    candidates.push(path.resolve(path.dirname(currentFile), '..', 'firebase-applet-config.json'));
  } catch {
    // Ignore when import.meta.url is unavailable
  }

  for (const configPath of candidates) {
    try {
      if (!fs.existsSync(configPath)) continue;
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed?.projectId && parsed?.apiKey) {
        return {
          projectId: parsed.projectId,
          apiKey: parsed.apiKey,
          firestoreDatabaseId: parsed.firestoreDatabaseId || '(default)',
        };
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

const FIREBASE_CONFIG = loadFirebaseConfig();

// ============================================================================
// FIRESTORE REST VALUE SERIALIZATION
// ============================================================================
export function toFirestoreValue(val: unknown): Record<string, any> {
  if (val === null || val === undefined) {
    return { nullValue: null };
  }
  if (typeof val === 'boolean') {
    return { booleanValue: val };
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      return { nullValue: null };
    }
    if (Number.isInteger(val)) {
      return { integerValue: String(val) };
    }
    return { doubleValue: val };
  }
  if (typeof val === 'string') {
    return { stringValue: val };
  }
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.map((item) => toFirestoreValue(item)),
      },
    };
  }
  if (typeof val === 'object') {
    return {
      mapValue: {
        fields: toFirestoreFields(val as Record<string, unknown>),
      },
    };
  }
  return { stringValue: String(val) };
}

export function toFirestoreFields(obj: Record<string, unknown>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    fields[key] = toFirestoreValue(value);
  }
  return fields;
}

// ============================================================================
// SERVER-SIDE PLATFORM ADMIN AUTHENTICATION & AUTHORIZATION
// ============================================================================
export interface VerifiedAdminCandidate {
  uid: string;
  email: string;
  emailVerified: boolean;
  customClaims: Record<string, any>;
  idToken: string;
}

export interface AdminAuthorizationDecision {
  authorized: boolean;
  configuredViaEnv: boolean;
  reason: string;
}

function parseCsvEnvSet(raw?: string, lowerCase = false): Set<string> {
  if (!raw || typeof raw !== 'string') return new Set();
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => (lowerCase ? entry.toLowerCase() : entry));
  return new Set(entries);
}

/**
 * Evaluates strictly server-side Platform Owner/Admin authorization.
 * - Never trusts client headers, localStorage, query params, or Firestore user roles.
 * - Supports Firebase custom claim `stoqoPlatformAdmin: true`.
 * - Supports server-only env vars `STOQO_ADMIN_UIDS` and `STOQO_ADMIN_EMAILS`.
 * - Email matching ALWAYS requires `emailVerified === true`.
 */
export function evaluatePlatformAdminAuthorization(
  user: VerifiedAdminCandidate,
  env: Record<string, string | undefined> = process.env
): AdminAuthorizationDecision {
  const envUids = parseCsvEnvSet(env.STOQO_ADMIN_UIDS, false);
  const envEmails = parseCsvEnvSet(env.STOQO_ADMIN_EMAILS, true);
  const configuredViaEnv = envUids.size > 0 || envEmails.size > 0;

  // 1. Firebase Auth custom claim (highest authority if provisioned via Firebase Admin SDK)
  if (user.customClaims && user.customClaims.stoqoPlatformAdmin === true) {
    return {
      authorized: true,
      configuredViaEnv,
      reason: 'FIREBASE_CUSTOM_CLAIM',
    };
  }

  // 2. Explicit server env UID allowlist
  if (envUids.size > 0 && envUids.has(user.uid)) {
    return {
      authorized: true,
      configuredViaEnv: true,
      reason: 'ENV_ADMIN_UID',
    };
  }

  // 3. Explicit server env Email allowlist (requires verified email)
  const normalizedEmail = (user.email || '').trim().toLowerCase();
  if (envEmails.size > 0) {
    if (user.emailVerified && normalizedEmail && envEmails.has(normalizedEmail)) {
      return {
        authorized: true,
        configuredViaEnv: true,
        reason: 'ENV_ADMIN_EMAIL',
      };
    }
    return {
      authorized: false,
      configuredViaEnv: true,
      reason: 'NOT_IN_ENV_ADMIN_ALLOWLIST',
    };
  }

  // If STOQO_ADMIN_UIDS was explicitly configured without emails, do NOT fall back to default email
  if (envUids.size > 0) {
    return {
      authorized: false,
      configuredViaEnv: true,
      reason: 'NOT_IN_ENV_ADMIN_UID_ALLOWLIST',
    };
  }

  // 4. Default bootstrap platform owner fallback (only when env allowlists are unset)
  if (user.emailVerified && normalizedEmail === DEFAULT_PLATFORM_OWNER_EMAIL) {
    return {
      authorized: true,
      configuredViaEnv: false,
      reason: 'BOOTSTRAP_PLATFORM_OWNER',
    };
  }

  return {
    authorized: false,
    configuredViaEnv: false,
    reason: 'NOT_PLATFORM_ADMIN',
  };
}

// ============================================================================
// FIRESTORE REST ADAPTER (AUTHENTICATED WITH VERIFIED ADMIN ID TOKEN)
// ============================================================================
export interface FirestoreDocEntry {
  id: string;
  data: Record<string, any>;
}

export interface AdminFirestoreAdapter {
  listCollection: (collectionPath: string, idToken: string) => Promise<FirestoreDocEntry[]>;
  getDocument: (docPath: string, idToken: string) => Promise<Record<string, any> | null>;
  createDocument: (
    collectionPath: string,
    documentId: string,
    data: Record<string, unknown>,
    idToken: string
  ) => Promise<{ created: true; data: Record<string, any> } | { created: false; alreadyExists: true }>;
  patchDocument: (
    docPath: string,
    data: Record<string, unknown>,
    updateMaskFields: string[] | null,
    idToken: string
  ) => Promise<Record<string, any>>;
  deleteDocument: (docPath: string, idToken: string) => Promise<boolean>;
}

export interface AdminCoreDependencies {
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  env?: Record<string, string | undefined>;
  verifyFirebaseToken?: (idToken: string) => Promise<VerifiedAdminCandidate | null>;
  firestore?: AdminFirestoreAdapter;
}

function getFirestoreBaseUrl(): string {
  if (!FIREBASE_CONFIG) {
    throw new Error('Firebase configuration file (firebase-applet-config.json) is not available.');
  }
  const dbId = encodeURIComponent(FIREBASE_CONFIG.firestoreDatabaseId || '(default)');
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    FIREBASE_CONFIG.projectId
  )}/databases/${dbId}/documents`;
}

function buildFirestoreHeaders(idToken: string, includeJsonContentType = false): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${idToken}`,
  };
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  if (FIREBASE_CONFIG?.projectId) {
    const projectId = encodeURIComponent(FIREBASE_CONFIG.projectId);
    const rawDbId = FIREBASE_CONFIG.firestoreDatabaseId || '(default)';
    const encodedDbId = encodeURIComponent(rawDbId);
    headers['google-cloud-resource-prefix'] = `projects/${projectId}/databases/${encodedDbId}`;
    headers['x-goog-request-params'] =
      rawDbId === '(default)'
        ? `project_id=${projectId}`
        : `project_id=${projectId}&database_id=${encodedDbId}`;
  }
  return headers;
}

function formatRestErrorSnippet(errText: string, maxLen = 400): string {
  return String(errText || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function extractDocIdFromName(docName: string): string {
  const parts = String(docName || '').split('/');
  return parts[parts.length - 1] || '';
}

function createRestFirestoreAdapter(fetchFn: typeof fetch): AdminFirestoreAdapter {
  return {
    async listCollection(collectionPath: string, idToken: string): Promise<FirestoreDocEntry[]> {
      const base = getFirestoreBaseUrl();
      const segments = collectionPath
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean);
      const collectionId = segments[segments.length - 1];
      const parentSegments = segments.slice(0, -1);
      const runQueryUrl =
        parentSegments.length > 0
          ? `${base}/${parentSegments.map(encodeURIComponent).join('/')}:runQuery`
          : `${base}:runQuery`;

      // Use client-authorized RunQuery RPC (POST :runQuery) instead of Admin/IAM-only ListDocuments (GET /collection)
      const resp = await fetchFn(runQueryUrl, {
        method: 'POST',
        headers: buildFirestoreHeaders(idToken, true),
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId }],
          },
        }),
      });

      if (resp.status === 404) {
        return [];
      }
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(
          `Firestore runQuery failed (${resp.status}) on ${collectionPath}: ${formatRestErrorSnippet(errText)}`
        );
      }

      const payload = (await resp.json()) as Array<{
        document?: { name?: string; fields?: Record<string, any> };
        readTime?: string;
      }>;

      const results: FirestoreDocEntry[] = [];
      if (Array.isArray(payload)) {
        for (const row of payload) {
          if (row?.document?.name) {
            results.push({
              id: extractDocIdFromName(row.document.name),
              data: fromFirestoreFields(row.document.fields || {}),
            });
          }
        }
      }

      return results;
    },

    async getDocument(docPath: string, idToken: string): Promise<Record<string, any> | null> {
      const base = getFirestoreBaseUrl();
      const resp = await fetchFn(`${base}/${docPath}`, {
        method: 'GET',
        headers: buildFirestoreHeaders(idToken, false),
      });

      if (resp.status === 404) {
        return null;
      }
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(
          `Firestore get failed (${resp.status}) on ${docPath}: ${formatRestErrorSnippet(errText)}`
        );
      }

      const payload = (await resp.json()) as { fields?: Record<string, any> };
      return fromFirestoreFields(payload.fields || {});
    },

    async createDocument(
      collectionPath: string,
      documentId: string,
      data: Record<string, unknown>,
      idToken: string
    ) {
      const base = getFirestoreBaseUrl();
      const url = new URL(`${base}/${collectionPath}`);
      url.searchParams.set('documentId', documentId);

      const resp = await fetchFn(url.toString(), {
        method: 'POST',
        headers: buildFirestoreHeaders(idToken, true),
        body: JSON.stringify({
          fields: toFirestoreFields(data),
        }),
      });

      if (resp.status === 409) {
        return { created: false as const, alreadyExists: true as const };
      }
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(
          `Firestore create failed (${resp.status}) on ${collectionPath}/${documentId}: ${formatRestErrorSnippet(
            errText
          )}`
        );
      }

      const payload = (await resp.json()) as { fields?: Record<string, any> };
      return {
        created: true as const,
        data: fromFirestoreFields(payload.fields || {}),
      };
    },

    async patchDocument(
      docPath: string,
      data: Record<string, unknown>,
      updateMaskFields: string[] | null,
      idToken: string
    ): Promise<Record<string, any>> {
      const base = getFirestoreBaseUrl();
      const url = new URL(`${base}/${docPath}`);
      if (updateMaskFields && updateMaskFields.length > 0) {
        for (const fieldPath of updateMaskFields) {
          url.searchParams.append('updateMask.fieldPaths', fieldPath);
        }
      }

      const resp = await fetchFn(url.toString(), {
        method: 'PATCH',
        headers: buildFirestoreHeaders(idToken, true),
        body: JSON.stringify({
          fields: toFirestoreFields(data),
        }),
      });

      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(
          `Firestore patch failed (${resp.status}) on ${docPath}: ${formatRestErrorSnippet(errText)}`
        );
      }

      const payload = (await resp.json()) as { fields?: Record<string, any> };
      return fromFirestoreFields(payload.fields || {});
    },

    async deleteDocument(docPath: string, idToken: string): Promise<boolean> {
      const base = getFirestoreBaseUrl();
      const resp = await fetchFn(`${base}/${docPath}`, {
        method: 'DELETE',
        headers: buildFirestoreHeaders(idToken, false),
      });

      if (resp.status === 404) {
        return false;
      }
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        throw new Error(
          `Firestore delete failed (${resp.status}) on ${docPath}: ${formatRestErrorSnippet(errText)}`
        );
      }
      return true;
    },
  };
}

// ============================================================================
// UTILITY HELPERS
// ============================================================================
function getIstDateString(ms: number): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(ms));
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) return `${year}-${month}-${day}`;
  } catch {
    // Fallback below
  }
  return new Date(ms).toISOString().slice(0, 10);
}

function getMonthKeyIst(isoOrMs: string | number | null | undefined): string | null {
  const ms = parseValidTimestampMs(isoOrMs);
  if (ms === null) return null;
  return getIstDateString(ms).slice(0, 7); // YYYY-MM
}

function formatMonthLabel(monthKey: string): string {
  const [y, m] = monthKey.split('-').map(Number);
  if (!y || !m) return monthKey;
  try {
    return new Intl.DateTimeFormat('en-IN', {
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(Date.UTC(y, m - 1, 1)));
  } catch {
    return monthKey;
  }
}

function parseActivationDateMs(rawDate: unknown, nowMs: number): number | null {
  if (rawDate === undefined || rawDate === null || rawDate === '') {
    return nowMs;
  }
  if (typeof rawDate !== 'string') return null;
  const trimmed = rawDate.trim();
  if (!trimmed) return nowMs;

  // Date-only input YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const todayIst = getIstDateString(nowMs);
    if (trimmed === todayIst) {
      // Exact current timestamp for today's activation so time-of-day is accurate
      return nowMs;
    }
    const parsed = Date.parse(`${trimmed}T00:00:00+05:30`);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  return parseValidTimestampMs(trimmed);
}

function sanitizeIdempotencyKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (cleaned.length < 8 || cleaned.length > 72) return null;
  return cleaned;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function runNext() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () =>
    runNext()
  );
  await Promise.all(workers);
  return results;
}

function normalizeManualPaymentRecord(
  id: string,
  data: Record<string, any>
): ManualSubscriptionPayment {
  const rawMethod = String(data.paymentMethod || 'CASH').toUpperCase();
  const paymentMethod: ManualPaymentMethod = ALLOWED_PAYMENT_METHODS.has(
    rawMethod as ManualPaymentMethod
  )
    ? (rawMethod as ManualPaymentMethod)
    : 'OTHER';

  const amount = Number(data.amount || 0);
  return {
    id,
    customerUid: String(data.customerUid || ''),
    tenantId: String(data.tenantId || ''),
    restaurantName: String(data.restaurantName || data.tenantId || ''),
    customerName: String(data.customerName || ''),
    customerEmail: String(data.customerEmail || ''),
    customerPhone: String(data.customerPhone || ''),
    amount,
    amountInPaise: Number(data.amountInPaise || Math.round(amount * 100)),
    currency: String(data.currency || STOQO_MONTHLY_CURRENCY),
    paymentMethod,
    durationMonths: Number(data.durationMonths || 1),
    activationDate: String(data.activationDate || data.timestamp || ''),
    effectiveStartDate: String(data.effectiveStartDate || data.activationDate || ''),
    expiryDate: String(data.expiryDate || ''),
    previousExpiryDate: data.previousExpiryDate ? String(data.previousExpiryDate) : null,
    adminUid: String(data.adminUid || ''),
    adminEmail: String(data.adminEmail || ''),
    timestamp: String(data.timestamp || data.createdAt || ''),
    paymentReference: String(data.paymentReference || ''),
    paymentNotes: String(data.paymentNotes || ''),
    activationSource: 'MANUAL_ADMIN',
    paymentSource: 'MANUAL',
    idempotencyKey: String(data.idempotencyKey || id),
  };
}

function normalizeDeletionAuditLog(
  id: string,
  data: Record<string, any>
): AdminDeletionAuditLog {
  const rawAction = String(data.action || 'RESTAURANT_ACCOUNT_DELETED') as AdminDeletionAuditAction;
  const rawCancelMode =
    data.cancellationMode === 'IMMEDIATE' || data.cancellationMode === 'END_OF_CYCLE'
      ? data.cancellationMode
      : null;
  const rawCancelResult = String(data.cancellationResult || 'NOT_REQUESTED');
  const cancellationResult: AdminDeletionAuditLog['cancellationResult'] =
    rawCancelResult === 'SUCCEEDED' ||
    rawCancelResult === 'ALREADY_CANCELLED' ||
    rawCancelResult === 'FAILED'
      ? rawCancelResult
      : 'NOT_REQUESTED';

  const rawDeactivation = String(data.deactivationStatus || 'NONE');
  const deactivationStatus: AdminDeletionAuditLog['deactivationStatus'] =
    rawDeactivation === 'DEACTIVATED_STAGED' ||
    rawDeactivation === 'RESTORED' ||
    rawDeactivation === 'PURGED'
      ? rawDeactivation
      : 'NONE';

  const rawPerm = String(data.permanentDeletionStatus || 'NOT_DELETED');
  const permanentDeletionStatus: AdminDeletionAuditLog['permanentDeletionStatus'] =
    rawPerm === 'SCHEDULED_AFTER_RETENTION' ||
    rawPerm === 'RESTORED' ||
    rawPerm === 'OPERATIONAL_DATA_PURGED'
      ? rawPerm
      : 'NOT_DELETED';

  return {
    id,
    action: rawAction,
    adminUid: String(data.adminUid || ''),
    adminEmail: String(data.adminEmail || ''),
    tenantId: String(data.tenantId || ''),
    restaurantName: String(data.restaurantName || data.tenantId || ''),
    timestamp: String(data.timestamp || data.createdAt || ''),
    previousSubscriptionStatus: String(data.previousSubscriptionStatus || 'NONE'),
    hadActiveSubscription: Boolean(data.hadActiveSubscription),
    razorpaySubscriptionId: data.razorpaySubscriptionId
      ? String(data.razorpaySubscriptionId)
      : null,
    razorpaySubscriptionStatus: data.razorpaySubscriptionStatus
      ? String(data.razorpaySubscriptionStatus)
      : null,
    cancellationRequested: Boolean(data.cancellationRequested),
    cancellationMode: rawCancelMode,
    cancellationResult,
    cancellationError: data.cancellationError ? String(data.cancellationError) : null,
    deactivationStatus,
    permanentDeletionStatus,
    retentionUntil: data.retentionUntil ? String(data.retentionUntil) : null,
    deletionReason: String(data.deletionReason || ''),
    acknowledgedActiveSubscriptionWarning: Boolean(data.acknowledgedActiveSubscriptionWarning),
    acknowledgedContinuedBillingRisk: Boolean(data.acknowledgedContinuedBillingRisk),
    revokedUsersCount: Number(data.revokedUsersCount || 0),
    purgedOperationalDocsCount: Number(data.purgedOperationalDocsCount || 0),
    preservedFinancialRecords: data.preservedFinancialRecords !== false,
  };
}

// ============================================================================
// CREATE ADMIN ROUTER CORE
// ============================================================================
export function createAdminCore(deps: AdminCoreDependencies = {}) {
  const adminRouter = express.Router();
  const fetchFn = deps.fetchImpl || fetch;
  const getNowMs = deps.nowMs || (() => Date.now());
  const firestore = deps.firestore || createRestFirestoreAdapter(fetchFn);
  const envVars = deps.env || process.env;

  // Per-key in-flight mutexes to prevent concurrent double-click race conditions
  const inFlightActivations = new Map<string, Promise<any>>();
  const inFlightCancellations = new Set<string>();
  const inFlightDeletions = new Set<string>();
  const inFlightPurges = new Set<string>();

  async function writeDeletionAuditLog(
    entry: Omit<AdminDeletionAuditLog, 'id'>,
    idToken: string,
    explicitId?: string
  ): Promise<string> {
    const auditId =
      explicitId ||
      `del_audit_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
    const docData: AdminDeletionAuditLog = {
      id: auditId,
      ...entry,
    };
    await firestore.createDocument(
      'adminDeletionAuditLogs',
      auditId,
      docData as unknown as Record<string, unknown>,
      idToken
    );
    return auditId;
  }

  /**
   * Authoritatively inspects a restaurant's subscription status from Firestore AND
   * live Razorpay Subscriptions API (when a Razorpay subscription ID is linked).
   */
  async function inspectAuthoritativeSubscription(params: {
    tenantId: string;
    restaurant: Record<string, any>;
    subscription: Record<string, any> | null;
    nowMs: number;
  }) {
    const { tenantId, restaurant, subscription, nowMs } = params;
    const entitlement = evaluateSubscriptionEntitlement(
      restaurant as any,
      subscription as any,
      nowMs
    );

    const isManualSub =
      entitlement.paymentSource === 'MANUAL' ||
      subscription?.paymentSource === 'MANUAL' ||
      subscription?.activationSource === 'MANUAL_ADMIN';

    const razorpaySubscriptionId =
      typeof subscription?.razorpaySubscriptionId === 'string' &&
      subscription.razorpaySubscriptionId.trim().length > 0
        ? subscription.razorpaySubscriptionId.trim()
        : null;

    let razorpaySubscriptionStatus: string | null =
      typeof subscription?.razorpaySubscriptionStatus === 'string' &&
      subscription.razorpaySubscriptionStatus.trim().length > 0
        ? subscription.razorpaySubscriptionStatus.trim().toLowerCase()
        : null;

    let autoPayAuthorized = Boolean(subscription?.autoPayAuthorized);
    let cancelAtPeriodEnd = Boolean(subscription?.cancelAtPeriodEnd);
    let nextBillingDate: string | null =
      (typeof subscription?.nextChargeAt === 'string' && subscription.nextChargeAt) ||
      entitlement.activePeriodEndDate ||
      null;
    let currentPeriodEnd: string | null =
      entitlement.activePeriodEndDate ||
      (typeof subscription?.currentPeriodEnd === 'string' ? subscription.currentPeriodEnd : null);

    let razorpayLiveChecked = false;
    let razorpayLiveError: string | null = null;
    let liveRazorpayPayload: Record<string, any> | null = null;

    const rzpKey = (envVars.RAZORPAY_KEY_ID || '').trim();
    const rzpSecret = (envVars.RAZORPAY_KEY_SECRET || '').trim();

    if (razorpaySubscriptionId && /^sub_[a-zA-Z0-9_]+$/.test(razorpaySubscriptionId)) {
      if (rzpKey && rzpSecret) {
        try {
          const rzpRes = await fetchFn(
            `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(razorpaySubscriptionId)}`,
            {
              method: 'GET',
              headers: {
                Authorization: getRazorpayBasicAuthHeader(rzpKey, rzpSecret),
              },
            }
          );
          if (rzpRes.ok) {
            const rzpData: any = await rzpRes.json().catch(() => null);
            if (rzpData && rzpData.id === razorpaySubscriptionId) {
              // Tenant boundary validation when Razorpay notes specify restaurantId
              if (rzpData?.notes?.restaurantId && rzpData.notes.restaurantId !== tenantId) {
                razorpayLiveError =
                  'Razorpay subscription tenant metadata mismatch detected during inspection.';
              } else {
                razorpayLiveChecked = true;
                liveRazorpayPayload = rzpData;
                const liveStatus = String(rzpData.status || '').toLowerCase();
                if (liveStatus) {
                  razorpaySubscriptionStatus = liveStatus;
                }
                if (typeof rzpData.charge_at === 'number' && rzpData.charge_at > 0) {
                  nextBillingDate = new Date(rzpData.charge_at * 1000).toISOString();
                } else if (typeof rzpData.current_end === 'number' && rzpData.current_end > 0) {
                  nextBillingDate = new Date(rzpData.current_end * 1000).toISOString();
                }
                if (typeof rzpData.current_end === 'number' && rzpData.current_end > 0) {
                  currentPeriodEnd = new Date(rzpData.current_end * 1000).toISOString();
                }
                if (liveStatus === 'active' || liveStatus === 'authenticated' || liveStatus === 'pending') {
                  autoPayAuthorized = true;
                } else if (liveStatus === 'cancelled' || liveStatus === 'completed' || liveStatus === 'halted') {
                  autoPayAuthorized = false;
                  if (liveStatus === 'cancelled') {
                    cancelAtPeriodEnd = true;
                  }
                }
              }
            }
          } else {
            const errBody: any = await rzpRes.json().catch(() => ({}));
            razorpayLiveError =
              errBody?.error?.description ||
              `Razorpay status check failed (HTTP ${rzpRes.status}). Falling back to stored subscription state.`;
          }
        } catch (err) {
          razorpayLiveError =
            err instanceof Error
              ? err.message
              : 'Unable to reach Razorpay API; using stored subscription state.';
        }
      } else {
        razorpayLiveError =
          'Razorpay API credentials are not configured on server; using stored subscription state.';
      }
    }

    const rzpStatusNorm = (razorpaySubscriptionStatus || '').toLowerCase();
    const hasActiveRecurringRazorpay = Boolean(
      razorpaySubscriptionId &&
        !cancelAtPeriodEnd &&
        (rzpStatusNorm === 'active' ||
          rzpStatusNorm === 'authenticated' ||
          rzpStatusNorm === 'pending' ||
          (autoPayAuthorized &&
            rzpStatusNorm !== 'cancelled' &&
            rzpStatusNorm !== 'completed' &&
            rzpStatusNorm !== 'halted'))
    );

    // An active paid subscription (Razorpay or Manual) or active recurring Razorpay mandate triggers the warning
    const isPaidCycleStillActive =
      entitlement.isPaidActive &&
      !(String(subscription?.status || '').toUpperCase() === 'CANCELLED' && !cancelAtPeriodEnd);

    const hasActiveSubscription = Boolean(isPaidCycleStillActive || hasActiveRecurringRazorpay);

    const canCancelRazorpaySubscription = Boolean(
      razorpaySubscriptionId &&
        /^sub_[a-zA-Z0-9_]+$/.test(razorpaySubscriptionId) &&
        rzpStatusNorm !== 'cancelled' &&
        rzpStatusNorm !== 'completed' &&
        !cancelAtPeriodEnd
    );

    const paymentSource: AdminDeletionPreviewResponse['paymentSource'] = isManualSub
      ? 'MANUAL'
      : razorpaySubscriptionId || subscription?.razorpayPaymentId
      ? 'RAZORPAY'
      : entitlement.isTrialActive
      ? 'TRIAL'
      : 'NONE';

    const effectiveStatusLabel = hasActiveRecurringRazorpay
      ? 'ACTIVE'
      : entitlement.isPaidActive && cancelAtPeriodEnd
      ? 'CANCELLED_AT_PERIOD_END'
      : entitlement.status;

    return {
      entitlement,
      hasActiveSubscription,
      hasActiveRecurringRazorpay,
      razorpayLiveChecked,
      razorpayLiveError,
      liveRazorpayPayload,
      subscriptionStatus: effectiveStatusLabel,
      planName: String(subscription?.planName || STOQO_MONTHLY_PLAN_NAME),
      amount: Number(subscription?.amount || STOQO_MONTHLY_PRICE_INR),
      currency: String(subscription?.currency || STOQO_MONTHLY_CURRENCY),
      paymentSource,
      nextBillingDate: hasActiveRecurringRazorpay || entitlement.isPaidActive ? nextBillingDate : null,
      currentPeriodEnd,
      trialEndDate: entitlement.trialEndDate,
      razorpaySubscriptionId,
      razorpaySubscriptionStatus,
      autoPayAuthorized,
      cancelAtPeriodEnd,
      canCancelRazorpaySubscription,
    };
  }

  async function defaultVerifyFirebaseTokenWithClaims(
    idToken: string
  ): Promise<VerifiedAdminCandidate | null> {
    if (!FIREBASE_CONFIG?.apiKey || !idToken) return null;
    try {
      const resp = await fetchFn(
        `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(
          FIREBASE_CONFIG.apiKey
        )}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken }),
        }
      );
      if (!resp.ok) return null;
      const data = (await resp.json()) as {
        users?: Array<{
          localId?: string;
          email?: string;
          emailVerified?: boolean;
          customAttributes?: string;
        }>;
      };
      const user = data?.users?.[0];
      if (!user?.localId) return null;

      let customClaims: Record<string, any> = {};
      if (typeof user.customAttributes === 'string' && user.customAttributes.trim().length > 0) {
        try {
          const parsed = JSON.parse(user.customAttributes);
          if (parsed && typeof parsed === 'object') {
            customClaims = parsed;
          }
        } catch {
          customClaims = {};
        }
      }

      return {
        uid: user.localId,
        email: user.email || '',
        emailVerified: Boolean(user.emailVerified),
        customClaims,
        idToken,
      };
    } catch {
      return null;
    }
  }

  const verifyFirebaseTokenFn = deps.verifyFirebaseToken || defaultVerifyFirebaseTokenWithClaims;

  async function requirePlatformAdmin(
    req: Request,
    res: Response
  ): Promise<{ user: VerifiedAdminCandidate; decision: AdminAuthorizationDecision } | null> {
    const authHeader = String(req.headers.authorization || '');
    if (!authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        error: 'Authentication required. Missing Bearer ID token.',
        code: 'UNAUTHENTICATED',
      });
      return null;
    }

    const idToken = authHeader.slice(7).trim();
    if (!idToken) {
      res.status(401).json({
        error: 'Authentication required. Empty Bearer ID token.',
        code: 'UNAUTHENTICATED',
      });
      return null;
    }

    const verifiedUser = await verifyFirebaseTokenFn(idToken);
    if (!verifiedUser) {
      res.status(401).json({
        error: 'Invalid or expired authentication session.',
        code: 'INVALID_TOKEN',
      });
      return null;
    }

    const decision = evaluatePlatformAdminAuthorization(verifiedUser, deps.env || process.env);
    if (!decision.authorized) {
      res.status(403).json({
        error: 'Forbidden. This endpoint is restricted strictly to the authorized STOQO Platform Owner.',
        code: 'ADMIN_FORBIDDEN',
      });
      return null;
    }

    return { user: verifiedUser, decision };
  }

  // --------------------------------------------------------------------------
  // 1. GET /api/admin/me — Server-verified Admin Check
  // --------------------------------------------------------------------------
  adminRouter.get('/me', async (req: Request, res: Response) => {
    const auth = await requirePlatformAdmin(req, res);
    if (!auth) return;

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      isAdmin: true,
      uid: auth.user.uid,
      email: auth.user.email,
      configuredViaEnv: auth.decision.configuredViaEnv,
    });
  });

  // --------------------------------------------------------------------------
  // 2. GET /api/admin/overview — Dashboard Metrics, All Tenants & Manual Ledger
  // --------------------------------------------------------------------------
  adminRouter.get('/overview', async (req: Request, res: Response) => {
    const auth = await requirePlatformAdmin(req, res);
    if (!auth) return;

    try {
      const nowMs = getNowMs();
      const idToken = auth.user.idToken;

      const [restaurantEntries, userEntries, manualPaymentEntries, deletionAuditEntries] =
        await Promise.all([
          firestore.listCollection('restaurants', idToken),
          firestore.listCollection('users', idToken).catch((err) => {
            console.warn(
              '[STOQO Admin] Non-fatal /users list fallback to per-tenant owner lookup:',
              err instanceof Error ? err.message : String(err)
            );
            return [];
          }),
          firestore.listCollection('manualSubscriptionPayments', idToken).catch((err) => {
            console.warn(
              '[STOQO Admin] Non-fatal /manualSubscriptionPayments list warning:',
              err instanceof Error ? err.message : String(err)
            );
            return [];
          }),
          firestore.listCollection('adminDeletionAuditLogs', idToken).catch((err) => {
            console.warn(
              '[STOQO Admin] Non-fatal /adminDeletionAuditLogs list warning:',
              err instanceof Error ? err.message : String(err)
            );
            return [];
          }),
        ]);

      const deletionAuditLogs: AdminDeletionAuditLog[] = deletionAuditEntries
        .map((entry) => normalizeDeletionAuditLog(entry.id, entry.data))
        .sort((a, b) => {
          const ta = parseValidTimestampMs(a.timestamp) ?? 0;
          const tb = parseValidTimestampMs(b.timestamp) ?? 0;
          return tb - ta;
        });

      const usersByUid = new Map<string, Record<string, any>>();
      for (const u of userEntries) {
        usersByUid.set(u.id, u.data);
        if (typeof u.data.uid === 'string' && u.data.uid) {
          usersByUid.set(u.data.uid, u.data);
        }
      }

      const manualPayments: ManualSubscriptionPayment[] = manualPaymentEntries
        .map((entry) => normalizeManualPaymentRecord(entry.id, entry.data))
        .sort((a, b) => {
          const ta = parseValidTimestampMs(a.timestamp) ?? 0;
          const tb = parseValidTimestampMs(b.timestamp) ?? 0;
          return tb - ta;
        });

      const manualPaymentsByTenant = new Map<string, ManualSubscriptionPayment[]>();
      for (const mp of manualPayments) {
        const list = manualPaymentsByTenant.get(mp.tenantId) || [];
        list.push(mp);
        manualPaymentsByTenant.set(mp.tenantId, list);
      }

      // Fetch subscriptions/current for every restaurant with bounded concurrency
      const tenantRecords = await mapWithConcurrency(
        restaurantEntries,
        10,
        async (restEntry) => {
          const tenantId = restEntry.id;
          const restaurant = restEntry.data;
          const subscription = await firestore
            .getDocument(`restaurants/${tenantId}/subscriptions/current`, idToken)
            .catch(() => null);

          const ownerUid = String(restaurant.ownerUid || '');
          let ownerProfile = ownerUid ? usersByUid.get(ownerUid) || null : null;

          // Fallback 1: direct single-document GET on /users/{ownerUid}
          if (!ownerProfile && ownerUid) {
            ownerProfile = await firestore
              .getDocument(`users/${ownerUid}`, idToken)
              .catch(() => null);
          }

          // Fallback 2: restaurant's own staff subcollection if root user doc is missing
          if (!ownerProfile && ownerUid) {
            ownerProfile = await firestore
              .getDocument(`restaurants/${tenantId}/users/${ownerUid}`, idToken)
              .catch(() => null);
          }

          return { tenantId, restaurant, subscription, ownerProfile };
        }
      );

      let activePaidCount = 0;
      let freeTrialCount = 0;
      let expiredCount = 0;
      let manualActiveCount = 0;

      const monthlyMap = new Map<
        string,
        {
          manualRevenueInr: number;
          manualCount: number;
          razorpayRevenueInr: number;
          razorpayCount: number;
        }
      >();

      const ensureMonthBucket = (monthKey: string) => {
        let bucket = monthlyMap.get(monthKey);
        if (!bucket) {
          bucket = {
            manualRevenueInr: 0,
            manualCount: 0,
            razorpayRevenueInr: 0,
            razorpayCount: 0,
          };
          monthlyMap.set(monthKey, bucket);
        }
        return bucket;
      };

      const currentMonthKey = getIstDateString(nowMs).slice(0, 7);
      ensureMonthBucket(currentMonthKey);

      let totalManualRevenueInr = 0;
      for (const mp of manualPayments) {
        totalManualRevenueInr += mp.amount;
        const mKey = getMonthKeyIst(mp.activationDate || mp.timestamp) || currentMonthKey;
        const bucket = ensureMonthBucket(mKey);
        bucket.manualRevenueInr += mp.amount;
        bucket.manualCount += 1;
      }

      const allTenants: AdminTenantSummary[] = tenantRecords.map(
        ({ tenantId, restaurant, subscription, ownerProfile }) => {
          const isDeleted = isRestaurantRecordDeleted(restaurant);
          const entitlement = evaluateSubscriptionEntitlement(
            restaurant as any,
            subscription as any,
            nowMs
          );

          const tenantManualPayments = manualPaymentsByTenant.get(tenantId) || [];
          const latestManual = tenantManualPayments[0] || null;

          const isManualSub =
            entitlement.paymentSource === 'MANUAL' ||
            subscription?.paymentSource === 'MANUAL' ||
            subscription?.activationSource === 'MANUAL_ADMIN';

          const hasRazorpay = Boolean(
            subscription?.razorpayPaymentId || subscription?.razorpaySubscriptionId
          );

          const paymentSource: AdminTenantSummary['paymentSource'] = isManualSub
            ? 'MANUAL'
            : hasRazorpay
            ? 'RAZORPAY'
            : entitlement.isTrialActive
            ? 'TRIAL'
            : 'NONE';

          // Count active business KPIs ONLY for non-deleted restaurants
          if (!isDeleted) {
            if (entitlement.isPaidActive) {
              activePaidCount += 1;
              if (isManualSub) {
                manualActiveCount += 1;
              }
            } else if (entitlement.isTrialActive) {
              freeTrialCount += 1;
            } else {
              expiredCount += 1;
            }
          }

          // Include verified Razorpay payment record in monthly revenue summary if present (and not manual)
          // Historical billing records are preserved even if account was later deleted.
          if (!isManualSub && hasRazorpay && subscription?.lastVerifiedPaymentAt) {
            const rzMonth = getMonthKeyIst(subscription.lastVerifiedPaymentAt);
            if (rzMonth) {
              const bucket = ensureMonthBucket(rzMonth);
              bucket.razorpayRevenueInr += Number(subscription.amount || STOQO_MONTHLY_PRICE_INR);
              bucket.razorpayCount += 1;
            }
          }

          const customerName = String(
            ownerProfile?.name ||
              restaurant.ownerName ||
              latestManual?.customerName ||
              'Unnamed Owner'
          );
          const customerEmail = String(
            ownerProfile?.email || restaurant.ownerEmail || latestManual?.customerEmail || ''
          );
          const customerPhone = String(
            ownerProfile?.phone || restaurant.ownerPhone || latestManual?.customerPhone || ''
          );

          return {
            tenantId,
            restaurantName: String(restaurant.name || tenantId),
            ownerUid: String(restaurant.ownerUid || ''),
            customerName,
            customerEmail,
            customerPhone,
            registeredAt: restaurant.createdAt ? String(restaurant.createdAt) : null,
            trialStartDate: entitlement.trialStartDate,
            trialEndDate: entitlement.trialEndDate,
            status: entitlement.status,
            isEntitled: isDeleted ? false : entitlement.isEntitled,
            isPaidActive: entitlement.isPaidActive,
            isTrialActive: entitlement.isTrialActive,
            isExpired: !entitlement.isEntitled,
            remainingDays: entitlement.remainingDays,
            currentPeriodStart: subscription?.currentPeriodStart
              ? String(subscription.currentPeriodStart)
              : null,
            currentPeriodEnd: entitlement.activePeriodEndDate,
            effectiveExpiryDate: entitlement.effectiveExpiryDate,
            paymentSource,
            activationSource: subscription?.activationSource
              ? String(subscription.activationSource)
              : entitlement.activationSource,
            paymentMethod: subscription?.paymentMethod
              ? String(subscription.paymentMethod)
              : isManualSub && latestManual
              ? latestManual.paymentMethod
              : hasRazorpay
              ? 'RAZORPAY'
              : null,
            razorpaySubscriptionId: subscription?.razorpaySubscriptionId
              ? String(subscription.razorpaySubscriptionId)
              : null,
            razorpayPaymentId: subscription?.razorpayPaymentId
              ? String(subscription.razorpayPaymentId)
              : null,
            razorpaySubscriptionStatus: subscription?.razorpaySubscriptionStatus
              ? String(subscription.razorpaySubscriptionStatus)
              : null,
            autoPayAuthorized: Boolean(subscription?.autoPayAuthorized),
            cancelAtPeriodEnd: Boolean(subscription?.cancelAtPeriodEnd),
            nextBillingDate: subscription?.nextChargeAt
              ? String(subscription.nextChargeAt)
              : entitlement.activePeriodEndDate,
            planName: String(subscription?.planName || STOQO_MONTHLY_PLAN_NAME),
            manualActivationCount: tenantManualPayments.length,
            lastManualPaymentAt: latestManual?.timestamp || null,
            lastManualPaymentMethod: latestManual?.paymentMethod || null,
            lastManualAmount: latestManual ? latestManual.amount : null,
            currency: String(restaurant.currency || STOQO_MONTHLY_CURRENCY),
            subscriptionAmount: Number(subscription?.amount || STOQO_MONTHLY_PRICE_INR),
            accountStatus: isDeleted ? 'DELETED' : 'ACTIVE',
            isDeleted,
            deletedAt: restaurant.deletedAt ? String(restaurant.deletedAt) : null,
            deletedByEmail: restaurant.deletedByEmail ? String(restaurant.deletedByEmail) : null,
            deletionReason: restaurant.deletionReason ? String(restaurant.deletionReason) : null,
            retentionUntil: restaurant.retentionUntil ? String(restaurant.retentionUntil) : null,
            operationalDataPurgedAt: restaurant.operationalDataPurgedAt
              ? String(restaurant.operationalDataPurgedAt)
              : null,
          };
        }
      );

      const tenants = allTenants
        .filter((t) => !t.isDeleted)
        .sort((a, b) => {
          const ta = parseValidTimestampMs(a.registeredAt) ?? 0;
          const tb = parseValidTimestampMs(b.registeredAt) ?? 0;
          return tb - ta;
        });

      const deletedTenants = allTenants
        .filter((t) => t.isDeleted)
        .sort((a, b) => {
          const ta = parseValidTimestampMs(a.deletedAt || a.registeredAt) ?? 0;
          const tb = parseValidTimestampMs(b.deletedAt || b.registeredAt) ?? 0;
          return tb - ta;
        });

      const monthlyRevenue: AdminMonthlyRevenuePoint[] = Array.from(monthlyMap.entries())
        .map(([month, bucket]) => ({
          month,
          label: formatMonthLabel(month),
          manualRevenueInr: bucket.manualRevenueInr,
          manualCount: bucket.manualCount,
          razorpayRevenueInr: bucket.razorpayRevenueInr,
          razorpayCount: bucket.razorpayCount,
          totalRevenueInr: bucket.manualRevenueInr + bucket.razorpayRevenueInr,
        }))
        .sort((a, b) => b.month.localeCompare(a.month));

      const currentMonthBucket = monthlyMap.get(currentMonthKey);

      const responsePayload: AdminOverviewResponse = {
        admin: {
          uid: auth.user.uid,
          email: auth.user.email,
          configuredViaEnv: auth.decision.configuredViaEnv,
        },
        generatedAt: new Date(nowMs).toISOString(),
        stats: {
          totalTenants: tenants.length,
          activePaidCount,
          freeTrialCount,
          expiredCount,
          manualActiveCount,
          deletedCount: deletedTenants.length,
          totalManualActivations: manualPayments.length,
          totalManualRevenueInr,
          currentMonthManualRevenueInr: currentMonthBucket?.manualRevenueInr || 0,
          currentMonthTotalRevenueInr:
            (currentMonthBucket?.manualRevenueInr || 0) +
            (currentMonthBucket?.razorpayRevenueInr || 0),
        },
        monthlyRevenue,
        tenants,
        deletedTenants,
        manualPayments,
        deletionAuditLogs,
      };

      res.setHeader('Cache-Control', 'no-store');
      return res.json(responsePayload);
    } catch (error) {
      console.error('[STOQO Admin] Overview fetch error:', error);
      return res.status(500).json({
        error: 'Failed to load STOQO Admin overview.',
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // --------------------------------------------------------------------------
  // 3. GET /api/admin/tenant-history?tenantId=...
  // --------------------------------------------------------------------------
  adminRouter.get('/tenant-history', async (req: Request, res: Response) => {
    const auth = await requirePlatformAdmin(req, res);
    if (!auth) return;

    const tenantId = String(req.query.tenantId || '').trim();
    if (!isValidTenantId(tenantId)) {
      return res.status(400).json({ error: 'Valid tenantId query parameter is required.' });
    }

    try {
      const idToken = auth.user.idToken;
      const nowMs = getNowMs();

      const [restaurant, subscription, allManualPayments] = await Promise.all([
        firestore.getDocument(`restaurants/${tenantId}`, idToken),
        firestore.getDocument(`restaurants/${tenantId}/subscriptions/current`, idToken),
        firestore.listCollection('manualSubscriptionPayments', idToken).catch(() => []),
      ]);

      if (!restaurant) {
        return res.status(404).json({ error: 'Tenant restaurant not found.' });
      }

      const ownerUid = String(restaurant.ownerUid || '');
      const ownerProfile = ownerUid
        ? await firestore.getDocument(`users/${ownerUid}`, idToken).catch(() => null)
        : null;

      const entitlement = evaluateSubscriptionEntitlement(
        restaurant as any,
        subscription as any,
        nowMs
      );

      const history = allManualPayments
        .map((entry) => normalizeManualPaymentRecord(entry.id, entry.data))
        .filter((rec) => rec.tenantId === tenantId)
        .sort((a, b) => {
          const ta = parseValidTimestampMs(a.timestamp) ?? 0;
          const tb = parseValidTimestampMs(b.timestamp) ?? 0;
          return tb - ta;
        });

      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        tenantId,
        restaurantName: String(restaurant.name || tenantId),
        ownerUid,
        ownerProfile,
        subscription,
        entitlement,
        manualPayments: history,
      });
    } catch (error) {
      console.error('[STOQO Admin] Tenant history error:', error);
      return res.status(500).json({
        error: 'Failed to load tenant subscription history.',
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // --------------------------------------------------------------------------
  // 4. POST /api/admin/activate-manual — Idempotent Manual Cash/UPI Activation
  // --------------------------------------------------------------------------
  adminRouter.post('/activate-manual', async (req: Request, res: Response) => {
    const auth = await requirePlatformAdmin(req, res);
    if (!auth) return;

    const body = req.body || {};
    const tenantId = String(body.tenantId || '').trim();
    if (!isValidTenantId(tenantId)) {
      return res.status(400).json({ error: 'Valid tenantId is required.' });
    }

    const rawMethod = String(body.paymentMethod || 'CASH').trim().toUpperCase();
    if (!ALLOWED_PAYMENT_METHODS.has(rawMethod as ManualPaymentMethod)) {
      return res.status(400).json({
        error: 'Invalid paymentMethod. Must be one of: CASH, UPI, BANK_TRANSFER, OTHER.',
      });
    }
    const paymentMethod = rawMethod as ManualPaymentMethod;

    const durationMonths = Number(body.durationMonths ?? 1);
    if (!Number.isInteger(durationMonths) || !ALLOWED_DURATION_MONTHS.has(durationMonths)) {
      return res.status(400).json({
        error: 'Invalid durationMonths. Must be 1, 3, 6, or 12.',
      });
    }

    const amount = Number(body.amount ?? STOQO_MONTHLY_PRICE_INR * durationMonths);
    if (!Number.isFinite(amount) || amount < 1 || amount > 500000) {
      return res.status(400).json({
        error: 'Invalid amount. Amount received must be between ₹1 and ₹5,00,000.',
      });
    }
    const roundedAmount = Math.round(amount * 100) / 100;
    const amountInPaise = Math.round(roundedAmount * 100);

    const nowMs = getNowMs();
    const activationMs = parseActivationDateMs(body.activationDate, nowMs);
    if (activationMs === null) {
      return res.status(400).json({
        error: 'Invalid activationDate. Provide a valid YYYY-MM-DD or ISO timestamp.',
      });
    }

    const paymentReference = String(body.paymentReference || '').trim().slice(0, 120);
    const paymentNotes = String(body.paymentNotes || '').trim().slice(0, 500);

    let idempotencyKey = sanitizeIdempotencyKey(body.idempotencyKey);
    if (!idempotencyKey) {
      // Deterministic fallback key prevents accidental double-submission of identical payload within same minute
      const minuteBucket = Math.floor(nowMs / 60000);
      idempotencyKey = crypto
        .createHash('sha256')
        .update(
          `${tenantId}|${roundedAmount}|${paymentMethod}|${durationMonths}|${getIstDateString(
            activationMs
          )}|${paymentReference}|${minuteBucket}`
        )
        .digest('hex')
        .slice(0, 32);
    }

    const paymentRecordId = `manual_${idempotencyKey}`;
    const lockKey = `${tenantId}:${paymentRecordId}`;

    // Coalesce concurrent duplicate clicks for the same idempotency key
    const existingInFlight = inFlightActivations.get(lockKey);
    if (existingInFlight) {
      try {
        const result = await existingInFlight;
        return res.status(result.status).json(result.body);
      } catch (err) {
        return res.status(500).json({
          error: 'Concurrent manual activation failed.',
          details: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const executionPromise = (async (): Promise<{ status: number; body: Record<string, any> }> => {
      const idToken = auth.user.idToken;
      const nowIso = new Date(nowMs).toISOString();

      // 1. Check idempotency record first to prevent duplicate activation
      const existingPaymentDoc = await firestore.getDocument(
        `manualSubscriptionPayments/${paymentRecordId}`,
        idToken
      );
      if (existingPaymentDoc) {
        return {
          status: 200,
          body: {
            ok: true,
            duplicate: true,
            message: 'This manual subscription activation was already recorded.',
            paymentRecord: normalizeManualPaymentRecord(paymentRecordId, existingPaymentDoc),
          },
        };
      }

      // 2. Load tenant restaurant, existing subscription, and owner profile
      const [restaurant, existingSub] = await Promise.all([
        firestore.getDocument(`restaurants/${tenantId}`, idToken),
        firestore.getDocument(`restaurants/${tenantId}/subscriptions/current`, idToken),
      ]);

      if (!restaurant) {
        return {
          status: 404,
          body: { error: `Tenant restaurant (${tenantId}) not found.` },
        };
      }

      if (isRestaurantRecordDeleted(restaurant)) {
        return {
          status: 409,
          body: {
            error:
              'This restaurant account is currently deleted/deactivated. Restore the account before activating a subscription.',
            code: 'TENANT_DELETED',
          },
        };
      }

      const ownerUid = String(restaurant.ownerUid || '');
      let ownerProfile = ownerUid
        ? await firestore.getDocument(`users/${ownerUid}`, idToken).catch(() => null)
        : null;
      if (!ownerProfile && ownerUid) {
        ownerProfile = await firestore
          .getDocument(`restaurants/${tenantId}/users/${ownerUid}`, idToken)
          .catch(() => null);
      }

      const existingEntitlement = evaluateSubscriptionEntitlement(
        restaurant as any,
        existingSub as any,
        nowMs
      );

      // 3. Calculate exact calendar-month expiry WITHOUT EVER shortening an existing valid paid period
      const existingPaidEndMs = existingEntitlement.isPaidActive
        ? parseValidTimestampMs(existingSub?.currentPeriodEnd)
        : null;

      const effectiveStartMs =
        existingPaidEndMs !== null && existingPaidEndMs > activationMs
          ? existingPaidEndMs
          : activationMs;

      let expiryMs = addCalendarMonths(effectiveStartMs, durationMonths);
      if (existingPaidEndMs !== null && expiryMs <= existingPaidEndMs) {
        expiryMs = addCalendarMonths(existingPaidEndMs, durationMonths);
      }

      const activationIso = new Date(activationMs).toISOString();
      const effectiveStartIso = new Date(effectiveStartMs).toISOString();
      const expiryIso = new Date(expiryMs).toISOString();
      const previousExpiryIso = existingPaidEndMs !== null ? new Date(existingPaidEndMs).toISOString() : null;

      const customerName = String(ownerProfile?.name || restaurant.ownerName || 'Restaurant Owner');
      const customerEmail = String(ownerProfile?.email || restaurant.ownerEmail || '');
      const customerPhone = String(ownerProfile?.phone || restaurant.ownerPhone || '');

      const paymentRecord: ManualSubscriptionPayment = {
        id: paymentRecordId,
        customerUid: ownerUid,
        tenantId,
        restaurantName: String(restaurant.name || tenantId),
        customerName,
        customerEmail,
        customerPhone,
        amount: roundedAmount,
        amountInPaise,
        currency: STOQO_MONTHLY_CURRENCY,
        paymentMethod,
        durationMonths,
        activationDate: activationIso,
        effectiveStartDate: effectiveStartIso,
        expiryDate: expiryIso,
        previousExpiryDate: previousExpiryIso,
        adminUid: auth.user.uid,
        adminEmail: auth.user.email,
        timestamp: nowIso,
        paymentReference,
        paymentNotes,
        activationSource: 'MANUAL_ADMIN',
        paymentSource: 'MANUAL',
        idempotencyKey,
      };

      // 4. Create immutable manual payment audit record atomically (fails with 409 on race)
      const createOutcome = await firestore.createDocument(
        'manualSubscriptionPayments',
        paymentRecordId,
        paymentRecord as unknown as Record<string, unknown>,
        idToken
      );

      if (createOutcome.created === false) {
        const duplicateDoc = await firestore.getDocument(
          `manualSubscriptionPayments/${paymentRecordId}`,
          idToken
        );
        return {
          status: 200,
          body: {
            ok: true,
            duplicate: true,
            message: 'This manual subscription activation was already recorded.',
            paymentRecord: duplicateDoc
              ? normalizeManualPaymentRecord(paymentRecordId, duplicateDoc)
              : paymentRecord,
          },
        };
      }

      // 5. Update (or create) restaurants/{tenantId}/subscriptions/current
      //    NEVER reset trialStartDate / trialEndDate / startDate / createdAt
      //    NEVER fabricate Razorpay payment/subscription IDs
      const subPatchData: Record<string, unknown> = {
        restaurantId: tenantId,
        planId: STOQO_MONTHLY_PLAN_ID,
        planName: STOQO_MONTHLY_PLAN_NAME,
        status: 'ACTIVE',
        amount: roundedAmount,
        amountInPaise,
        currency: STOQO_MONTHLY_CURRENCY,
        billingCycle: 'MONTHLY',
        paymentSource: 'MANUAL',
        activationSource: 'MANUAL_ADMIN',
        paymentMethod,
        manualPaymentId: paymentRecordId,
        manualPaymentReference: paymentReference || null,
        manualPaymentNotes: paymentNotes || null,
        manualActivatedByUid: auth.user.uid,
        manualActivatedByEmail: auth.user.email,
        manualDurationMonths: durationMonths,
        autoPayAuthorized: false,
        cancelAtPeriodEnd: false,
        currentPeriodStart: effectiveStartIso,
        currentPeriodEnd: expiryIso,
        lastVerifiedPaymentAt: nowIso,
        lastError: null,
        updatedAt: nowIso,
      };

      let updatedSub: Record<string, any>;
      if (!existingSub) {
        // Derive immutable historical trial dates from original restaurant creation timestamp
        const origCreatedMs = parseValidTimestampMs(restaurant.createdAt) ?? nowMs;
        const origCreatedIso = new Date(origCreatedMs).toISOString();
        const origTrialEndIso = new Date(origCreatedMs + STOQO_FREE_TRIAL_MS).toISOString();
        const fullNewSub: Record<string, unknown> = {
          ...subPatchData,
          startDate: origCreatedIso,
          trialStartDate: origCreatedIso,
          trialEndDate: origTrialEndIso,
          createdAt: origCreatedIso,
        };
        updatedSub = await firestore.patchDocument(
          `restaurants/${tenantId}/subscriptions/current`,
          fullNewSub,
          null,
          idToken
        );
      } else {
        // Explicit updateMask preserves createdAt, startDate, trialStartDate, trialEndDate,
        // and any historical Razorpay fields untouched.
        const updateMask = Object.keys(subPatchData);
        updatedSub = await firestore.patchDocument(
          `restaurants/${tenantId}/subscriptions/current`,
          subPatchData,
          updateMask,
          idToken
        );
      }

      // 6. Sync summary subscription field on root restaurant document (subscription key ONLY)
      const existingRestSub =
        restaurant.subscription && typeof restaurant.subscription === 'object'
          ? restaurant.subscription
          : {};
      await firestore
        .patchDocument(
          `restaurants/${tenantId}`,
          {
            subscription: {
              ...existingRestSub,
              planId: STOQO_MONTHLY_PLAN_ID,
              planName: STOQO_MONTHLY_PLAN_NAME,
              status: 'ACTIVE',
              amount: roundedAmount,
              amountInPaise,
              currency: STOQO_MONTHLY_CURRENCY,
              paymentSource: 'MANUAL',
              activationSource: 'MANUAL_ADMIN',
              paymentMethod,
              manualPaymentId: paymentRecordId,
              currentPeriodStart: effectiveStartIso,
              currentPeriodEnd: expiryIso,
              updatedAt: nowIso,
            },
          },
          ['subscription'],
          idToken
        )
        .catch((syncErr) => {
          console.warn('[STOQO Admin] Non-fatal restaurant summary sync warning:', syncErr);
        });

      // 7. Record immutable tenant audit log entry (non-fatal)
      const auditLogId = `audit_manual_${idempotencyKey.slice(0, 24)}`;
      await firestore
        .createDocument(
          `restaurants/${tenantId}/auditLogs`,
          auditLogId,
          {
            id: auditLogId,
            restaurantId: tenantId,
            action: 'MANUAL_SUBSCRIPTION_ACTIVATED',
            module: 'SUBSCRIPTION',
            actorUid: auth.user.uid,
            actorName: `STOQO Platform Admin (${auth.user.email})`,
            actorRole: 'OWNER',
            details: `Manually activated STOQO Professional for ${durationMonths} month(s) via ${paymentMethod} (₹${roundedAmount}). Valid until ${expiryIso}. Ref: ${
              paymentReference || 'N/A'
            }`,
            metadata: {
              manualPaymentId: paymentRecordId,
              paymentMethod,
              amount: roundedAmount,
              durationMonths,
              activationDate: activationIso,
              effectiveStartDate: effectiveStartIso,
              expiryDate: expiryIso,
              paymentSource: 'MANUAL',
              activationSource: 'MANUAL_ADMIN',
            },
            createdAt: nowIso,
          },
          idToken
        )
        .catch((auditErr) => {
          console.warn('[STOQO Admin] Non-fatal tenant auditLog warning:', auditErr);
        });

      const updatedEntitlement = evaluateSubscriptionEntitlement(
        restaurant as any,
        updatedSub as any,
        nowMs
      );

      return {
        status: 200,
        body: {
          ok: true,
          duplicate: false,
          message: `Subscription activated manually for ${durationMonths} month(s) via ${paymentMethod}.`,
          paymentRecord,
          subscription: updatedSub,
          entitlement: updatedEntitlement,
          plan: STOQO_PRO_MONTHLY_PLAN,
        },
      };
    })();

    inFlightActivations.set(lockKey, executionPromise);
    try {
      const result = await executionPromise;
      res.setHeader('Cache-Control', 'no-store');
      return res.status(result.status).json(result.body);
    } catch (error) {
      console.error('[STOQO Admin] Manual activation error:', error);
      return res.status(500).json({
        error: 'Failed to activate subscription manually.',
        details: error instanceof Error ? error.message : String(error),
      });
    } finally {
      inFlightActivations.delete(lockKey);
    }
  });

  // --------------------------------------------------------------------------
  // 5. GET /api/admin/deletion-preview?tenantId=...
  // Authoritatively inspects restaurant & live Razorpay subscription status
  // before allowing the Super Admin to proceed with account deletion.
  // --------------------------------------------------------------------------
  adminRouter.get('/deletion-preview', async (req: Request, res: Response) => {
    const auth = await requirePlatformAdmin(req, res);
    if (!auth) return;

    const tenantId = String(req.query.tenantId || '').trim();
    if (!isValidTenantId(tenantId)) {
      return res.status(400).json({ error: 'Valid tenantId query parameter is required.' });
    }

    try {
      const idToken = auth.user.idToken;
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();

      const [restaurant, subscription, staffEntries] = await Promise.all([
        firestore.getDocument(`restaurants/${tenantId}`, idToken),
        firestore.getDocument(`restaurants/${tenantId}/subscriptions/current`, idToken),
        firestore.listCollection(`restaurants/${tenantId}/users`, idToken).catch(() => []),
      ]);

      if (!restaurant) {
        return res.status(404).json({ error: 'Restaurant account not found.' });
      }

      const ownerUid = String(restaurant.ownerUid || '');
      let ownerProfile = ownerUid
        ? await firestore.getDocument(`users/${ownerUid}`, idToken).catch(() => null)
        : null;
      if (!ownerProfile && ownerUid) {
        ownerProfile = await firestore
          .getDocument(`restaurants/${tenantId}/users/${ownerUid}`, idToken)
          .catch(() => null);
      }

      const inspected = await inspectAuthoritativeSubscription({
        tenantId,
        restaurant,
        subscription,
        nowMs,
      });

      const activeStaffCount = staffEntries.filter((entry) => {
        const st = String(entry.data?.status || 'ACTIVE').toUpperCase();
        const acct = String(entry.data?.accountStatus || 'ACTIVE').toUpperCase();
        return acct !== 'SUSPENDED' && st === 'ACTIVE';
      }).length;

      const isDeleted = isRestaurantRecordDeleted(restaurant);
      const preview: AdminDeletionPreviewResponse = {
        tenantId,
        restaurantName: String(restaurant.name || tenantId),
        accountStatus: isDeleted ? 'DELETED' : 'ACTIVE',
        isDeleted,
        deletedAt: restaurant.deletedAt ? String(restaurant.deletedAt) : null,
        retentionUntil: restaurant.retentionUntil ? String(restaurant.retentionUntil) : null,
        operationalDataPurgedAt: restaurant.operationalDataPurgedAt
          ? String(restaurant.operationalDataPurgedAt)
          : null,
        ownerUid,
        ownerName: String(ownerProfile?.name || restaurant.ownerName || 'Unnamed Owner'),
        ownerEmail: String(ownerProfile?.email || restaurant.ownerEmail || ''),
        ownerPhone: String(ownerProfile?.phone || restaurant.ownerPhone || ''),
        staffCount: staffEntries.length,
        activeStaffCount,
        hasActiveSubscription: inspected.hasActiveSubscription,
        hasActiveRecurringRazorpay: inspected.hasActiveRecurringRazorpay,
        razorpayLiveChecked: inspected.razorpayLiveChecked,
        razorpayLiveError: inspected.razorpayLiveError,
        subscriptionStatus: inspected.subscriptionStatus,
        planName: inspected.planName,
        amount: inspected.amount,
        currency: inspected.currency,
        paymentSource: inspected.paymentSource,
        nextBillingDate: inspected.nextBillingDate,
        currentPeriodEnd: inspected.currentPeriodEnd,
        trialEndDate: inspected.trialEndDate,
        razorpaySubscriptionId: inspected.razorpaySubscriptionId,
        razorpaySubscriptionStatus: inspected.razorpaySubscriptionStatus,
        autoPayAuthorized: inspected.autoPayAuthorized,
        cancelAtPeriodEnd: inspected.cancelAtPeriodEnd,
        canCancelRazorpaySubscription: inspected.canCancelRazorpaySubscription,
        retentionDays: ACCOUNT_DELETION_RETENTION_DAYS,
        checkedAt: nowIso,
      };

      res.setHeader('Cache-Control', 'no-store');
      return res.json(preview);
    } catch (error) {
      console.error('[STOQO Admin] Deletion preview error:', error);
      return res.status(500).json({
        error: 'Failed to inspect restaurant subscription status.',
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // --------------------------------------------------------------------------
  // 6. POST /api/admin/cancel-subscription
  // Separate, explicitly confirmed Super Admin action to cancel a tenant's
  // recurring Razorpay subscription. Verifies Razorpay API success BEFORE
  // updating local Firestore status, prevents duplicates, and logs all attempts.
  // --------------------------------------------------------------------------
  adminRouter.post('/cancel-subscription', async (req: Request, res: Response) => {
    const auth = await requirePlatformAdmin(req, res);
    if (!auth) return;

    const body = req.body || {};
    const tenantId = String(body.tenantId || '').trim();
    if (!isValidTenantId(tenantId)) {
      return res.status(400).json({ error: 'Valid tenantId is required.' });
    }

    const cancelMode = String(body.cancelMode || '').trim().toUpperCase();
    if (cancelMode !== 'IMMEDIATE' && cancelMode !== 'END_OF_CYCLE') {
      return res.status(400).json({
        error: 'cancelMode must be either IMMEDIATE or END_OF_CYCLE.',
        code: 'INVALID_CANCEL_MODE',
      });
    }

    if (body.confirmCancellation !== true) {
      return res.status(400).json({
        error:
          'Explicit confirmation (confirmCancellation: true) is required before cancelling a recurring Razorpay subscription.',
        code: 'CANCELLATION_CONFIRMATION_REQUIRED',
      });
    }

    if (inFlightCancellations.has(tenantId)) {
      return res.status(409).json({
        error: 'A subscription cancellation request for this restaurant is already in progress.',
        code: 'CANCELLATION_IN_PROGRESS',
      });
    }

    const reason = String(body.reason || 'Cancelled by Super Admin prior to account deletion')
      .trim()
      .slice(0, 500);

    inFlightCancellations.add(tenantId);
    try {
      const idToken = auth.user.idToken;
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();

      const [restaurant, existingSub] = await Promise.all([
        firestore.getDocument(`restaurants/${tenantId}`, idToken),
        firestore.getDocument(`restaurants/${tenantId}/subscriptions/current`, idToken),
      ]);

      if (!restaurant) {
        return res.status(404).json({ error: 'Restaurant account not found.' });
      }

      const restaurantName = String(restaurant.name || tenantId);
      const previousSubStatus = String(existingSub?.status || 'NONE');
      const subId =
        typeof existingSub?.razorpaySubscriptionId === 'string'
          ? existingSub.razorpaySubscriptionId.trim()
          : '';

      if (!subId || !/^sub_[a-zA-Z0-9_]+$/.test(subId)) {
        return res.status(400).json({
          error: 'No recurring Razorpay subscription is linked to this restaurant.',
          code: 'NO_RAZORPAY_SUBSCRIPTION',
        });
      }

      const rzpKey = (envVars.RAZORPAY_KEY_ID || '').trim();
      const rzpSecret = (envVars.RAZORPAY_KEY_SECRET || '').trim();
      if (!rzpKey || !rzpSecret) {
        const failErr =
          'Razorpay API credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured on the server.';
        await writeDeletionAuditLog(
          {
            action: 'SUBSCRIPTION_CANCEL_FAILED',
            adminUid: auth.user.uid,
            adminEmail: auth.user.email,
            tenantId,
            restaurantName,
            timestamp: nowIso,
            previousSubscriptionStatus: previousSubStatus,
            hadActiveSubscription: true,
            razorpaySubscriptionId: subId,
            razorpaySubscriptionStatus: existingSub?.razorpaySubscriptionStatus || null,
            cancellationRequested: true,
            cancellationMode: cancelMode,
            cancellationResult: 'FAILED',
            cancellationError: failErr,
            deactivationStatus: isRestaurantRecordDeleted(restaurant) ? 'DEACTIVATED_STAGED' : 'NONE',
            permanentDeletionStatus: isRestaurantRecordDeleted(restaurant)
              ? 'SCHEDULED_AFTER_RETENTION'
              : 'NOT_DELETED',
            retentionUntil: restaurant.retentionUntil || null,
            deletionReason: reason,
            acknowledgedActiveSubscriptionWarning: true,
            acknowledgedContinuedBillingRisk: false,
            revokedUsersCount: 0,
            purgedOperationalDocsCount: 0,
            preservedFinancialRecords: true,
          },
          idToken
        ).catch(() => {});

        return res.status(503).json({
          ok: false,
          error: failErr,
          code: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
        });
      }

      const authHeader = getRazorpayBasicAuthHeader(rzpKey, rzpSecret);

      // Step 1: Verify live subscription state and tenant ownership on Razorpay
      const getRes = await fetchFn(
        `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(subId)}`,
        {
          method: 'GET',
          headers: { Authorization: authHeader },
        }
      );

      if (!getRes.ok) {
        const errBody: any = await getRes.json().catch(() => ({}));
        const failErr =
          errBody?.error?.description ||
          `Failed to verify subscription with Razorpay (HTTP ${getRes.status}). Local status was not modified.`;
        await writeDeletionAuditLog(
          {
            action: 'SUBSCRIPTION_CANCEL_FAILED',
            adminUid: auth.user.uid,
            adminEmail: auth.user.email,
            tenantId,
            restaurantName,
            timestamp: nowIso,
            previousSubscriptionStatus: previousSubStatus,
            hadActiveSubscription: true,
            razorpaySubscriptionId: subId,
            razorpaySubscriptionStatus: existingSub?.razorpaySubscriptionStatus || null,
            cancellationRequested: true,
            cancellationMode: cancelMode,
            cancellationResult: 'FAILED',
            cancellationError: failErr,
            deactivationStatus: isRestaurantRecordDeleted(restaurant) ? 'DEACTIVATED_STAGED' : 'NONE',
            permanentDeletionStatus: isRestaurantRecordDeleted(restaurant)
              ? 'SCHEDULED_AFTER_RETENTION'
              : 'NOT_DELETED',
            retentionUntil: restaurant.retentionUntil || null,
            deletionReason: reason,
            acknowledgedActiveSubscriptionWarning: true,
            acknowledgedContinuedBillingRisk: false,
            revokedUsersCount: 0,
            purgedOperationalDocsCount: 0,
            preservedFinancialRecords: true,
          },
          idToken
        ).catch(() => {});

        return res.status(502).json({
          ok: false,
          error: failErr,
          code: 'RAZORPAY_LOOKUP_FAILED',
        });
      }

      const liveRzpSub: any = await getRes.json();
      if (liveRzpSub?.notes?.restaurantId && liveRzpSub.notes.restaurantId !== tenantId) {
        return res.status(403).json({
          ok: false,
          error: 'Razorpay subscription does not belong to this restaurant tenant.',
          code: 'TENANT_MISMATCH',
        });
      }

      const liveStatus = String(liveRzpSub?.status || '').toLowerCase();
      let alreadyCancelled = false;
      let verifiedRzpStatus = liveStatus || 'cancelled';
      let verifiedCurrentEndIso: string | null =
        typeof liveRzpSub?.current_end === 'number' && liveRzpSub.current_end > 0
          ? new Date(liveRzpSub.current_end * 1000).toISOString()
          : existingSub?.currentPeriodEnd
          ? String(existingSub.currentPeriodEnd)
          : null;

      if (liveStatus === 'cancelled' || liveStatus === 'completed') {
        alreadyCancelled = true;
      } else {
        // Step 2: Execute verified Razorpay cancellation request
        const cancelAtCycleEnd = cancelMode === 'END_OF_CYCLE' ? 1 : 0;
        const cancelRes = await fetchFn(
          `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(subId)}/cancel`,
          {
            method: 'POST',
            headers: {
              Authorization: authHeader,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ cancel_at_cycle_end: cancelAtCycleEnd }),
          }
        );

        const cancelBody: any = await cancelRes.json().catch(() => ({}));
        if (!cancelRes.ok) {
          const failErr =
            cancelBody?.error?.description ||
            `Razorpay rejected subscription cancellation (HTTP ${cancelRes.status}). Local subscription status was NOT changed.`;
          await writeDeletionAuditLog(
            {
              action: 'SUBSCRIPTION_CANCEL_FAILED',
              adminUid: auth.user.uid,
              adminEmail: auth.user.email,
              tenantId,
              restaurantName,
              timestamp: nowIso,
              previousSubscriptionStatus: previousSubStatus,
              hadActiveSubscription: true,
              razorpaySubscriptionId: subId,
              razorpaySubscriptionStatus: liveStatus || null,
              cancellationRequested: true,
              cancellationMode: cancelMode,
              cancellationResult: 'FAILED',
              cancellationError: failErr,
              deactivationStatus: isRestaurantRecordDeleted(restaurant)
                ? 'DEACTIVATED_STAGED'
                : 'NONE',
              permanentDeletionStatus: isRestaurantRecordDeleted(restaurant)
                ? 'SCHEDULED_AFTER_RETENTION'
                : 'NOT_DELETED',
              retentionUntil: restaurant.retentionUntil || null,
              deletionReason: reason,
              acknowledgedActiveSubscriptionWarning: true,
              acknowledgedContinuedBillingRisk: false,
              revokedUsersCount: 0,
              purgedOperationalDocsCount: 0,
              preservedFinancialRecords: true,
            },
            idToken
          ).catch(() => {});

          return res.status(cancelRes.status >= 400 ? cancelRes.status : 502).json({
            ok: false,
            error: failErr,
            code: 'RAZORPAY_CANCEL_FAILED',
          });
        }

        verifiedRzpStatus = String(cancelBody?.status || 'cancelled').toLowerCase();
        if (typeof cancelBody?.current_end === 'number' && cancelBody.current_end > 0) {
          verifiedCurrentEndIso = new Date(cancelBody.current_end * 1000).toISOString();
        }
      }

      // Step 3: ONLY AFTER Razorpay confirmed cancellation, update local Firestore subscription status
      const nextCancelAtPeriodEnd = cancelMode === 'END_OF_CYCLE';
      const nextPeriodEnd =
        cancelMode === 'IMMEDIATE'
          ? nowIso
          : verifiedCurrentEndIso || existingSub?.currentPeriodEnd || nowIso;

      const subPatch: Record<string, unknown> = {
        status: 'CANCELLED',
        cancelAtPeriodEnd: nextCancelAtPeriodEnd,
        autoPayAuthorized: false,
        razorpaySubscriptionStatus: verifiedRzpStatus,
        currentPeriodEnd: nextPeriodEnd,
        nextChargeAt: null,
        updatedAt: nowIso,
      };

      await firestore.patchDocument(
        `restaurants/${tenantId}/subscriptions/current`,
        subPatch,
        Object.keys(subPatch),
        idToken
      );

      // Sync summary subscription field on restaurant doc
      const existingRestSub =
        restaurant.subscription && typeof restaurant.subscription === 'object'
          ? restaurant.subscription
          : {};
      await firestore
        .patchDocument(
          `restaurants/${tenantId}`,
          {
            subscription: {
              ...existingRestSub,
              status: 'CANCELLED',
              cancelAtPeriodEnd: nextCancelAtPeriodEnd,
              autoPayAuthorized: false,
              razorpaySubscriptionStatus: verifiedRzpStatus,
              currentPeriodEnd: nextPeriodEnd,
              updatedAt: nowIso,
            },
          },
          ['subscription'],
          idToken
        )
        .catch(() => {});

      const auditLogId = await writeDeletionAuditLog(
        {
          action: 'SUBSCRIPTION_CANCELLED',
          adminUid: auth.user.uid,
          adminEmail: auth.user.email,
          tenantId,
          restaurantName,
          timestamp: nowIso,
          previousSubscriptionStatus: previousSubStatus,
          hadActiveSubscription: true,
          razorpaySubscriptionId: subId,
          razorpaySubscriptionStatus: verifiedRzpStatus,
          cancellationRequested: true,
          cancellationMode: cancelMode,
          cancellationResult: alreadyCancelled ? 'ALREADY_CANCELLED' : 'SUCCEEDED',
          cancellationError: null,
          deactivationStatus: isRestaurantRecordDeleted(restaurant) ? 'DEACTIVATED_STAGED' : 'NONE',
          permanentDeletionStatus: isRestaurantRecordDeleted(restaurant)
            ? 'SCHEDULED_AFTER_RETENTION'
            : 'NOT_DELETED',
          retentionUntil: restaurant.retentionUntil || null,
          deletionReason: reason,
          acknowledgedActiveSubscriptionWarning: true,
          acknowledgedContinuedBillingRisk: false,
          revokedUsersCount: 0,
          purgedOperationalDocsCount: 0,
          preservedFinancialRecords: true,
        },
        idToken
      );

      const responseBody: AdminCancelSubscriptionResponse = {
        ok: true,
        alreadyCancelled,
        tenantId,
        razorpaySubscriptionId: subId,
        cancelMode,
        razorpaySubscriptionStatus: verifiedRzpStatus,
        subscriptionStatus: 'CANCELLED',
        cancelAtPeriodEnd: nextCancelAtPeriodEnd,
        autoPayAuthorized: false,
        currentPeriodEnd: nextPeriodEnd,
        message: alreadyCancelled
          ? 'Razorpay subscription was already cancelled. Local STOQO billing status has been synchronized.'
          : cancelMode === 'IMMEDIATE'
          ? 'Recurring Razorpay subscription cancelled immediately. Future automatic renewals have been stopped.'
          : 'Recurring Razorpay subscription set to cancel at the end of the current billing cycle. No future renewal will be charged.',
        auditLogId,
      };

      res.setHeader('Cache-Control', 'no-store');
      return res.json(responseBody);
    } catch (error) {
      console.error('[STOQO Admin] Cancel subscription error:', error);
      return res.status(500).json({
        ok: false,
        error: 'Unexpected error while cancelling Razorpay subscription. Local status was not modified.',
        details: error instanceof Error ? error.message : String(error),
      });
    } finally {
      inFlightCancellations.delete(tenantId);
    }
  });

  // --------------------------------------------------------------------------
  // 7. POST /api/admin/delete-restaurant
  // Super Admin-only staged permanent account deletion with exact restaurant name
  // verification, active subscription safeguards (NEVER silently cancels Razorpay),
  // full staff/session revocation, multi-restaurant user isolation, and immutable audit log.
  // --------------------------------------------------------------------------
  adminRouter.post('/delete-restaurant', async (req: Request, res: Response) => {
    const auth = await requirePlatformAdmin(req, res);
    if (!auth) return;

    const body = req.body || {};
    const tenantId = String(body.tenantId || '').trim();
    if (!isValidTenantId(tenantId)) {
      return res.status(400).json({ error: 'Valid tenantId is required.' });
    }

    const confirmRestaurantName = String(body.confirmRestaurantName || '').trim();
    if (!confirmRestaurantName) {
      return res.status(400).json({
        error: 'You must type the exact restaurant name to confirm deletion.',
        code: 'CONFIRMATION_NAME_REQUIRED',
      });
    }

    const reason = String(body.reason || '').trim().slice(0, 500);
    if (reason.length < 3) {
      return res.status(400).json({
        error: 'A deletion reason (at least 3 characters) is required for the admin audit log.',
        code: 'DELETION_REASON_REQUIRED',
      });
    }

    if (inFlightDeletions.has(tenantId)) {
      return res.status(409).json({
        error: 'Account deletion for this restaurant is already in progress.',
        code: 'DELETION_IN_PROGRESS',
      });
    }

    inFlightDeletions.add(tenantId);
    try {
      const idToken = auth.user.idToken;
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();
      const retentionUntilIso = new Date(nowMs + ACCOUNT_DELETION_RETENTION_MS).toISOString();

      const [restaurant, subscription] = await Promise.all([
        firestore.getDocument(`restaurants/${tenantId}`, idToken),
        firestore.getDocument(`restaurants/${tenantId}/subscriptions/current`, idToken),
      ]);

      if (!restaurant) {
        return res.status(404).json({ error: 'Restaurant account not found.' });
      }

      const restaurantName = String(restaurant.name || '').trim();

      // Exact restaurant name match check (case-sensitive exact trimmed match)
      if (confirmRestaurantName !== restaurantName) {
        return res.status(400).json({
          error: `Restaurant name confirmation did not match. Please type "${restaurantName}" exactly.`,
          code: 'RESTAURANT_NAME_MISMATCH',
        });
      }

      // Idempotent handling if already deleted
      if (isRestaurantRecordDeleted(restaurant)) {
        const resp: AdminDeleteRestaurantResponse = {
          ok: true,
          alreadyDeleted: true,
          tenantId,
          restaurantName,
          accountStatus: 'DELETED',
          deletedAt: String(restaurant.deletedAt || nowIso),
          retentionUntil: String(restaurant.retentionUntil || retentionUntilIso),
          revokedUsersCount: 0,
          revokedAuthorizationsCount: 0,
          revokedInvitationsCount: 0,
          removedAccountLinksCount: 0,
          updatedRootUsersCount: 0,
          hadActiveSubscription: false,
          subscriptionStillActive: false,
          preservedFinancialRecords: true,
          auditLogId: 'already_deleted',
          message: 'This restaurant account was already deleted and deactivated.',
        };
        res.setHeader('Cache-Control', 'no-store');
        return res.json(resp);
      }

      // Authoritative subscription check (NEVER silently modifies/cancels Razorpay!)
      const inspected = await inspectAuthoritativeSubscription({
        tenantId,
        restaurant,
        subscription,
        nowMs,
      });

      const acknowledgedActiveSubscriptionWarning =
        body.acknowledgeActiveSubscriptionWarning === true;
      const acknowledgedContinuedBillingRisk = body.acknowledgeContinuedBillingRisk === true;

      if (inspected.hasActiveSubscription) {
        if (!acknowledgedActiveSubscriptionWarning) {
          return res.status(409).json({
            error:
              'ACTIVE SUBSCRIPTION DETECTED! You must explicitly review and acknowledge the active subscription warning before deleting this restaurant.',
            code: 'ACTIVE_SUBSCRIPTION_WARNING_REQUIRED',
            subscription: {
              status: inspected.subscriptionStatus,
              planName: inspected.planName,
              amount: inspected.amount,
              razorpaySubscriptionId: inspected.razorpaySubscriptionId,
              nextBillingDate: inspected.nextBillingDate,
            },
          });
        }
        if (!acknowledgedContinuedBillingRisk) {
          return res.status(409).json({
            error:
              'This restaurant still has an active subscription. Deleting the account will NOT automatically cancel Razorpay billing. You must explicitly confirm that you understand the subscription may continue billing.',
            code: 'CONTINUED_BILLING_CONFIRMATION_REQUIRED',
            subscription: {
              status: inspected.subscriptionStatus,
              planName: inspected.planName,
              amount: inspected.amount,
              razorpaySubscriptionId: inspected.razorpaySubscriptionId,
              nextBillingDate: inspected.nextBillingDate,
            },
          });
        }
      }

      // 1. Mark restaurant root document as DELETED with 30-day staged retention period
      const deletionPatch: Record<string, unknown> = {
        accountStatus: 'DELETED',
        isDeleted: true,
        deletedAt: nowIso,
        deletedByUid: auth.user.uid,
        deletedByEmail: auth.user.email,
        deletionReason: reason,
        retentionUntil: retentionUntilIso,
        updatedAt: nowIso,
      };
      await firestore.patchDocument(
        `restaurants/${tenantId}`,
        deletionPatch,
        Object.keys(deletionPatch),
        idToken
      );

      // 2. Load all memberships, authorizations, and invitations ONLY for this tenant
      const [staffDocs, authDocs, inviteDocs] = await Promise.all([
        firestore.listCollection(`restaurants/${tenantId}/users`, idToken).catch(() => []),
        firestore.listCollection(`restaurants/${tenantId}/authorizations`, idToken).catch(() => []),
        firestore.listCollection(`restaurants/${tenantId}/invitations`, idToken).catch(() => []),
      ]);

      const affectedUids = new Set<string>();
      const affectedLookupIds = new Set<string>();

      const ownerUid = typeof restaurant.ownerUid === 'string' ? restaurant.ownerUid.trim() : '';
      if (ownerUid) {
        affectedUids.add(ownerUid);
        affectedLookupIds.add(`uid_${ownerUid}`);
      }
      if (typeof restaurant.ownerEmail === 'string' && restaurant.ownerEmail.trim()) {
        affectedLookupIds.add(
          `email_${sha256HexNode(restaurant.ownerEmail.trim().toLowerCase())}`
        );
      }
      if (typeof restaurant.ownerPhone === 'string' && restaurant.ownerPhone.trim()) {
        affectedLookupIds.add(`phone_${sha256HexNode(restaurant.ownerPhone.trim())}`);
      }

      // 3. Revoke all tenant staff memberships (restaurants/{tenantId}/users/*)
      let revokedUsersCount = 0;
      await mapWithConcurrency(staffDocs, 8, async (entry) => {
        const uid = String(entry.data?.uid || entry.id || '').trim();
        if (uid) affectedUids.add(uid);
        for (const lid of buildLookupIdsForMember({ ...entry.data, uid })) {
          affectedLookupIds.add(lid);
        }
        await firestore
          .patchDocument(
            `restaurants/${tenantId}/users/${entry.id}`,
            {
              status: 'SUSPENDED',
              accountStatus: 'SUSPENDED',
              revokedAt: nowIso,
              revokedReason: 'RESTAURANT_DELETED',
              updatedAt: nowIso,
            },
            ['status', 'accountStatus', 'revokedAt', 'revokedReason', 'updatedAt'],
            idToken
          )
          .then(() => {
            revokedUsersCount += 1;
          })
          .catch((err) => {
            console.warn(
              `[STOQO Admin] Warning revoking staff ${entry.id} in ${tenantId}:`,
              err instanceof Error ? err.message : String(err)
            );
          });
      });

      // 4. Revoke all tenant authorizations (restaurants/{tenantId}/authorizations/*)
      let revokedAuthorizationsCount = 0;
      await mapWithConcurrency(authDocs, 8, async (entry) => {
        for (const rawUid of [entry.data?.attachedUid, entry.data?.targetUid]) {
          if (typeof rawUid === 'string' && rawUid.trim()) affectedUids.add(rawUid.trim());
        }
        for (const lid of buildLookupIdsForMember(entry.data)) {
          affectedLookupIds.add(lid);
        }
        await firestore
          .patchDocument(
            `restaurants/${tenantId}/authorizations/${entry.id}`,
            {
              status: 'SUSPENDED',
              accountStatus: 'SUSPENDED',
              revokedAt: nowIso,
              updatedAt: nowIso,
            },
            ['status', 'accountStatus', 'revokedAt', 'updatedAt'],
            idToken
          )
          .then(() => {
            revokedAuthorizationsCount += 1;
          })
          .catch((err) => {
            console.warn(
              `[STOQO Admin] Warning revoking authorization ${entry.id} in ${tenantId}:`,
              err instanceof Error ? err.message : String(err)
            );
          });
      });

      // 5. Revoke all pending/existing invitations (restaurants/{tenantId}/invitations/*)
      let revokedInvitationsCount = 0;
      await mapWithConcurrency(inviteDocs, 8, async (entry) => {
        for (const lid of buildLookupIdsForMember(entry.data)) {
          affectedLookupIds.add(lid);
        }
        await firestore
          .patchDocument(
            `restaurants/${tenantId}/invitations/${entry.id}`,
            {
              status: 'REVOKED',
              updatedAt: nowIso,
            },
            ['status', 'updatedAt'],
            idToken
          )
          .then(() => {
            revokedInvitationsCount += 1;
          })
          .catch((err) => {
            console.warn(
              `[STOQO Admin] Warning revoking invitation ${entry.id} in ${tenantId}:`,
              err instanceof Error ? err.message : String(err)
            );
          });
      });

      // 6. Remove ONLY this tenant's restaurantId from each affected user's root /users/{uid}.restaurantIds.
      // NEVER delete the user account or affect their other restaurants!
      let updatedRootUsersCount = 0;
      await mapWithConcurrency(Array.from(affectedUids), 8, async (uid) => {
        try {
          const rootUser = await firestore.getDocument(`users/${uid}`, idToken);
          if (!rootUser) return;

          // Also collect root email/phone lookup IDs so no stale /accountLinks remain for this tenant
          for (const lid of buildLookupIdsForMember({
            uid,
            email: rootUser.email,
            phone: rootUser.phone,
          })) {
            affectedLookupIds.add(lid);
          }

          const currentIds: string[] = Array.isArray(rootUser.restaurantIds)
            ? rootUser.restaurantIds.filter((id): id is string => typeof id === 'string')
            : [];
          if (currentIds.includes(tenantId)) {
            const remainingIds = currentIds.filter((id) => id !== tenantId);
            await firestore.patchDocument(
              `users/${uid}`,
              { restaurantIds: remainingIds },
              ['restaurantIds'],
              idToken
            );
            updatedRootUsersCount += 1;
          }
        } catch (err) {
          console.warn(
            `[STOQO Admin] Non-fatal root user restaurantIds unlink warning (${uid}):`,
            err instanceof Error ? err.message : String(err)
          );
        }
      });

      // 7. Delete ONLY /accountLinks/{lookupId}/restaurants/{tenantId} (never touches other restaurants!)
      let removedAccountLinksCount = 0;
      await mapWithConcurrency(Array.from(affectedLookupIds), 8, async (lookupId) => {
        try {
          const deleted = await firestore.deleteDocument(
            `accountLinks/${lookupId}/restaurants/${tenantId}`,
            idToken
          );
          if (deleted) removedAccountLinksCount += 1;
        } catch {
          // Non-fatal if link doc did not exist
        }
      });

      // 8. Record immutable audit log in global /adminDeletionAuditLogs AND tenant /auditLogs
      const auditLogId = await writeDeletionAuditLog(
        {
          action: 'RESTAURANT_ACCOUNT_DELETED',
          adminUid: auth.user.uid,
          adminEmail: auth.user.email,
          tenantId,
          restaurantName,
          timestamp: nowIso,
          previousSubscriptionStatus: inspected.subscriptionStatus,
          hadActiveSubscription: inspected.hasActiveSubscription,
          razorpaySubscriptionId: inspected.razorpaySubscriptionId,
          razorpaySubscriptionStatus: inspected.razorpaySubscriptionStatus,
          cancellationRequested: false,
          cancellationMode: null,
          cancellationResult: 'NOT_REQUESTED',
          cancellationError: null,
          deactivationStatus: 'DEACTIVATED_STAGED',
          permanentDeletionStatus: 'SCHEDULED_AFTER_RETENTION',
          retentionUntil: retentionUntilIso,
          deletionReason: reason,
          acknowledgedActiveSubscriptionWarning,
          acknowledgedContinuedBillingRisk,
          revokedUsersCount,
          purgedOperationalDocsCount: 0,
          preservedFinancialRecords: true,
        },
        idToken
      );

      await firestore
        .createDocument(
          `restaurants/${tenantId}/auditLogs`,
          `tenant_${auditLogId}`,
          {
            id: `tenant_${auditLogId}`,
            restaurantId: tenantId,
            action: 'RESTAURANT_ACCOUNT_DELETED',
            entity: 'Restaurant',
            entityId: tenantId,
            actorUid: auth.user.uid,
            actorName: `STOQO Super Admin (${auth.user.email})`,
            actorRole: 'OWNER',
            details: `Restaurant account deactivated & scheduled for operational data purge after ${ACCOUNT_DELETION_RETENTION_DAYS}-day retention (${retentionUntilIso}). Reason: ${reason}. Revoked ${revokedUsersCount} staff membership(s). Billing/financial records preserved.`,
            createdAt: nowIso,
          },
          idToken
        )
        .catch(() => {});

      const responseBody: AdminDeleteRestaurantResponse = {
        ok: true,
        alreadyDeleted: false,
        tenantId,
        restaurantName,
        accountStatus: 'DELETED',
        deletedAt: nowIso,
        retentionUntil: retentionUntilIso,
        revokedUsersCount,
        revokedAuthorizationsCount,
        revokedInvitationsCount,
        removedAccountLinksCount,
        updatedRootUsersCount,
        hadActiveSubscription: inspected.hasActiveSubscription,
        subscriptionStillActive: inspected.hasActiveSubscription,
        preservedFinancialRecords: true,
        auditLogId,
        message: inspected.hasActiveSubscription
          ? `Restaurant "${restaurantName}" has been deactivated and all user sessions/access revoked. Note: its subscription was NOT automatically cancelled — manage billing separately if needed.`
          : `Restaurant "${restaurantName}" has been deactivated, removed from active listings, and all user sessions/access revoked. Operational data is eligible for purge after ${ACCOUNT_DELETION_RETENTION_DAYS} days while billing & audit records remain preserved.`,
      };

      res.setHeader('Cache-Control', 'no-store');
      return res.json(responseBody);
    } catch (error) {
      console.error('[STOQO Admin] Delete restaurant error:', error);
      return res.status(500).json({
        error: 'Failed to delete restaurant account.',
        details: error instanceof Error ? error.message : String(error),
      });
    } finally {
      inFlightDeletions.delete(tenantId);
    }
  });

  // --------------------------------------------------------------------------
  // 8. POST /api/admin/restore-restaurant
  // Allows Super Admin to reverse staged deactivation during the 30-day
  // retention window before operational data has been purged.
  // --------------------------------------------------------------------------
  adminRouter.post('/restore-restaurant', async (req: Request, res: Response) => {
    const auth = await requirePlatformAdmin(req, res);
    if (!auth) return;

    const body = req.body || {};
    const tenantId = String(body.tenantId || '').trim();
    if (!isValidTenantId(tenantId)) {
      return res.status(400).json({ error: 'Valid tenantId is required.' });
    }
    const reason = String(body.reason || 'Restored by Super Admin during retention window')
      .trim()
      .slice(0, 500);

    try {
      const idToken = auth.user.idToken;
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();

      const [restaurant, subscription] = await Promise.all([
        firestore.getDocument(`restaurants/${tenantId}`, idToken),
        firestore.getDocument(`restaurants/${tenantId}/subscriptions/current`, idToken),
      ]);

      if (!restaurant) {
        return res.status(404).json({ error: 'Restaurant account not found.' });
      }
      if (!isRestaurantRecordDeleted(restaurant)) {
        return res.status(409).json({
          error: 'Restaurant account is already active.',
          code: 'ALREADY_ACTIVE',
        });
      }
      if (restaurant.operationalDataPurgedAt) {
        return res.status(409).json({
          error:
            'Operational data has already been permanently purged for this restaurant and cannot be restored.',
          code: 'ALREADY_PURGED',
        });
      }

      const restaurantName = String(restaurant.name || tenantId);
      const restorePatch: Record<string, unknown> = {
        accountStatus: 'ACTIVE',
        isDeleted: false,
        deletedAt: null,
        deletedByUid: null,
        deletedByEmail: null,
        deletionReason: null,
        retentionUntil: null,
        updatedAt: nowIso,
      };
      await firestore.patchDocument(
        `restaurants/${tenantId}`,
        restorePatch,
        Object.keys(restorePatch),
        idToken
      );

      // Restore owner membership and root restaurantIds link cleanly
      const ownerUid = typeof restaurant.ownerUid === 'string' ? restaurant.ownerUid.trim() : '';
      if (ownerUid) {
        await firestore
          .patchDocument(
            `restaurants/${tenantId}/users/${ownerUid}`,
            {
              status: 'ACTIVE',
              accountStatus: 'ACTIVE',
              updatedAt: nowIso,
            },
            ['status', 'accountStatus', 'updatedAt'],
            idToken
          )
          .catch(() => {});

        const rootOwner = await firestore.getDocument(`users/${ownerUid}`, idToken).catch(() => null);
        if (rootOwner) {
          const existingIds: string[] = Array.isArray(rootOwner.restaurantIds)
            ? rootOwner.restaurantIds.filter((id): id is string => typeof id === 'string')
            : [];
          if (!existingIds.includes(tenantId)) {
            await firestore
              .patchDocument(
                `users/${ownerUid}`,
                { restaurantIds: [...existingIds, tenantId] },
                ['restaurantIds'],
                idToken
              )
              .catch(() => {});
          }
        }
      }

      const auditLogId = await writeDeletionAuditLog(
        {
          action: 'RESTAURANT_ACCOUNT_RESTORED',
          adminUid: auth.user.uid,
          adminEmail: auth.user.email,
          tenantId,
          restaurantName,
          timestamp: nowIso,
          previousSubscriptionStatus: String(subscription?.status || 'NONE'),
          hadActiveSubscription: false,
          razorpaySubscriptionId: subscription?.razorpaySubscriptionId || null,
          razorpaySubscriptionStatus: subscription?.razorpaySubscriptionStatus || null,
          cancellationRequested: false,
          cancellationMode: null,
          cancellationResult: 'NOT_REQUESTED',
          cancellationError: null,
          deactivationStatus: 'RESTORED',
          permanentDeletionStatus: 'RESTORED',
          retentionUntil: null,
          deletionReason: reason,
          acknowledgedActiveSubscriptionWarning: false,
          acknowledgedContinuedBillingRisk: false,
          revokedUsersCount: 0,
          purgedOperationalDocsCount: 0,
          preservedFinancialRecords: true,
        },
        idToken
      );

      const responseBody: AdminRestoreRestaurantResponse = {
        ok: true,
        tenantId,
        restaurantName,
        accountStatus: 'ACTIVE',
        restoredAt: nowIso,
        auditLogId,
        message: `Restaurant "${restaurantName}" has been restored and owner access re-enabled.`,
      };

      res.setHeader('Cache-Control', 'no-store');
      return res.json(responseBody);
    } catch (error) {
      console.error('[STOQO Admin] Restore restaurant error:', error);
      return res.status(500).json({
        error: 'Failed to restore restaurant account.',
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // --------------------------------------------------------------------------
  // 9. POST /api/admin/purge-restaurant
  // Separate post-retention operational data purge. Only permitted AFTER the
  // staged retention window has expired. Strictly preserves legally required
  // billing, payment, subscription, purchase, vendorPayment, and audit records.
  // --------------------------------------------------------------------------
  adminRouter.post('/purge-restaurant', async (req: Request, res: Response) => {
    const auth = await requirePlatformAdmin(req, res);
    if (!auth) return;

    const body = req.body || {};
    const tenantId = String(body.tenantId || '').trim();
    if (!isValidTenantId(tenantId)) {
      return res.status(400).json({ error: 'Valid tenantId is required.' });
    }

    const confirmRestaurantName = String(body.confirmRestaurantName || '').trim();
    if (body.confirmPermanentPurge !== true) {
      return res.status(400).json({
        error: 'Explicit permanent purge confirmation is required.',
        code: 'PURGE_CONFIRMATION_REQUIRED',
      });
    }

    if (inFlightPurges.has(tenantId)) {
      return res.status(409).json({
        error: 'Operational data purge for this restaurant is already in progress.',
        code: 'PURGE_IN_PROGRESS',
      });
    }

    inFlightPurges.add(tenantId);
    try {
      const idToken = auth.user.idToken;
      const nowMs = getNowMs();
      const nowIso = new Date(nowMs).toISOString();

      const [restaurant, subscription] = await Promise.all([
        firestore.getDocument(`restaurants/${tenantId}`, idToken),
        firestore.getDocument(`restaurants/${tenantId}/subscriptions/current`, idToken),
      ]);

      if (!restaurant) {
        return res.status(404).json({ error: 'Restaurant account not found.' });
      }

      const restaurantName = String(restaurant.name || '').trim();
      if (confirmRestaurantName !== restaurantName) {
        return res.status(400).json({
          error: `Restaurant name confirmation did not match. Please type "${restaurantName}" exactly.`,
          code: 'RESTAURANT_NAME_MISMATCH',
        });
      }

      if (!isRestaurantRecordDeleted(restaurant)) {
        return res.status(409).json({
          error:
            'Only deactivated/deleted restaurants can undergo operational data purge. Deactivate the account first.',
          code: 'NOT_DEACTIVATED',
        });
      }

      if (restaurant.operationalDataPurgedAt) {
        const resp: AdminPurgeRestaurantResponse = {
          ok: true,
          alreadyPurged: true,
          tenantId,
          restaurantName,
          operationalDataPurgedAt: String(restaurant.operationalDataPurgedAt),
          purgedOperationalDocsCount: 0,
          preservedFinancialRecords: true,
          auditLogId: 'already_purged',
          message: 'Non-financial operational data was already purged for this restaurant.',
        };
        res.setHeader('Cache-Control', 'no-store');
        return res.json(resp);
      }

      const retentionUntilMs = parseValidTimestampMs(restaurant.retentionUntil);
      if (retentionUntilMs !== null && nowMs < retentionUntilMs) {
        return res.status(409).json({
          error: `Retention period has not expired yet. Operational data purge is locked until ${restaurant.retentionUntil}.`,
          code: 'RETENTION_WINDOW_ACTIVE',
          retentionUntil: restaurant.retentionUntil,
        });
      }

      // Purge ONLY non-financial operational subcollections.
      // Strictly preserves: subscriptions, purchases, vendorPayments, auditLogs,
      // manualSubscriptionPayments, and adminDeletionAuditLogs.
      let purgedOperationalDocsCount = 0;
      for (const subCol of PURGEABLE_OPERATIONAL_SUBCOLLECTIONS) {
        const docs = await firestore
          .listCollection(`restaurants/${tenantId}/${subCol}`, idToken)
          .catch(() => []);
        await mapWithConcurrency(docs, 8, async (entry) => {
          const deleted = await firestore
            .deleteDocument(`restaurants/${tenantId}/${subCol}/${entry.id}`, idToken)
            .catch(() => false);
          if (deleted) purgedOperationalDocsCount += 1;
        });
      }

      const purgePatch: Record<string, unknown> = {
        operationalDataPurgedAt: nowIso,
        operationalDataPurgedByUid: auth.user.uid,
        updatedAt: nowIso,
      };
      await firestore.patchDocument(
        `restaurants/${tenantId}`,
        purgePatch,
        Object.keys(purgePatch),
        idToken
      );

      const reason = String(
        body.reason || restaurant.deletionReason || 'Post-retention operational data purge'
      )
        .trim()
        .slice(0, 500);

      const auditLogId = await writeDeletionAuditLog(
        {
          action: 'RESTAURANT_OPERATIONAL_DATA_PURGED',
          adminUid: auth.user.uid,
          adminEmail: auth.user.email,
          tenantId,
          restaurantName,
          timestamp: nowIso,
          previousSubscriptionStatus: String(subscription?.status || 'NONE'),
          hadActiveSubscription: false,
          razorpaySubscriptionId: subscription?.razorpaySubscriptionId || null,
          razorpaySubscriptionStatus: subscription?.razorpaySubscriptionStatus || null,
          cancellationRequested: false,
          cancellationMode: null,
          cancellationResult: 'NOT_REQUESTED',
          cancellationError: null,
          deactivationStatus: 'PURGED',
          permanentDeletionStatus: 'OPERATIONAL_DATA_PURGED',
          retentionUntil: restaurant.retentionUntil || null,
          deletionReason: reason,
          acknowledgedActiveSubscriptionWarning: false,
          acknowledgedContinuedBillingRisk: false,
          revokedUsersCount: 0,
          purgedOperationalDocsCount,
          preservedFinancialRecords: true,
        },
        idToken
      );

      const responseBody: AdminPurgeRestaurantResponse = {
        ok: true,
        alreadyPurged: false,
        tenantId,
        restaurantName,
        operationalDataPurgedAt: nowIso,
        purgedOperationalDocsCount,
        preservedFinancialRecords: true,
        auditLogId,
        message: `Purged ${purgedOperationalDocsCount} non-financial operational document(s) for "${restaurantName}". Billing, payment, subscription, and audit records remain preserved.`,
      };

      res.setHeader('Cache-Control', 'no-store');
      return res.json(responseBody);
    } catch (error) {
      console.error('[STOQO Admin] Purge restaurant error:', error);
      return res.status(500).json({
        error: 'Failed to purge operational data for this restaurant.',
        details: error instanceof Error ? error.message : String(error),
      });
    } finally {
      inFlightPurges.delete(tenantId);
    }
  });

  return {
    adminRouter,
    requirePlatformAdmin,
  };
}

/**
 * Lightweight standalone Express app for Vercel Serverless Function (/api/admin/[action].ts).
 * Zero heavy native dependencies.
 */
export function createAdminExpressApp(deps: AdminCoreDependencies = {}) {
  const app = express();
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  const { adminRouter } = createAdminCore(deps);
  app.use('/api/admin', adminRouter);
  app.use('/admin', adminRouter);
  return app;
}
