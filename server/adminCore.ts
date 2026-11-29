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
  AdminMonthlyRevenuePoint,
  AdminOverviewResponse,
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

// ============================================================================
// CREATE ADMIN ROUTER CORE
// ============================================================================
export function createAdminCore(deps: AdminCoreDependencies = {}) {
  const adminRouter = express.Router();
  const fetchFn = deps.fetchImpl || fetch;
  const getNowMs = deps.nowMs || (() => Date.now());
  const firestore = deps.firestore || createRestFirestoreAdapter(fetchFn);

  // Per-key in-flight mutex to prevent concurrent double-click race conditions
  const inFlightActivations = new Map<string, Promise<any>>();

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

      const [restaurantEntries, userEntries, manualPaymentEntries] = await Promise.all([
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
      ]);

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

      const tenants: AdminTenantSummary[] = tenantRecords.map(
        ({ tenantId, restaurant, subscription, ownerProfile }) => {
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

          // Include verified Razorpay payment record in monthly revenue summary if present (and not manual)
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
            isEntitled: entitlement.isEntitled,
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
            manualActivationCount: tenantManualPayments.length,
            lastManualPaymentAt: latestManual?.timestamp || null,
            lastManualPaymentMethod: latestManual?.paymentMethod || null,
            lastManualAmount: latestManual ? latestManual.amount : null,
            currency: String(restaurant.currency || STOQO_MONTHLY_CURRENCY),
            subscriptionAmount: Number(subscription?.amount || STOQO_MONTHLY_PRICE_INR),
          };
        }
      );

      // Sort tenants newest registered first
      tenants.sort((a, b) => {
        const ta = parseValidTimestampMs(a.registeredAt) ?? 0;
        const tb = parseValidTimestampMs(b.registeredAt) ?? 0;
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
          totalManualActivations: manualPayments.length,
          totalManualRevenueInr,
          currentMonthManualRevenueInr: currentMonthBucket?.manualRevenueInr || 0,
          currentMonthTotalRevenueInr:
            (currentMonthBucket?.manualRevenueInr || 0) +
            (currentMonthBucket?.razorpayRevenueInr || 0),
        },
        monthlyRevenue,
        tenants,
        manualPayments,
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
