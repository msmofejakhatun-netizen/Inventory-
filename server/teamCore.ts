import express, { Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { fromFirestoreFields, isValidTenantId } from './subscriptionCore.js';
import {
  toFirestoreFields,
  type FirestoreDocEntry,
} from './adminCore.js';

export interface TeamFirestoreAdapter {
  getDocument(docPath: string): Promise<Record<string, any> | null>;
  listCollection(collectionPath: string): Promise<FirestoreDocEntry[]>;
  setDocument(docPath: string, data: Record<string, unknown>, merge?: boolean): Promise<void>;
  deleteDocument(docPath: string): Promise<void>;
}
import {
  normalizeEmailAddress,
  normalizePhoneE164Loose,
  buildUidLookupId,
} from '../src/utils/accountLookup.js';
import { resolveEffectivePermissions, type CustomPermissionsMap } from '../src/utils/rbac.js';
import type { CountryDialOption } from '../src/utils/phoneNormalization.js';
import type {
  AccountDirectoryEntry,
  AuditLog,
  PhoneOtpVerificationProof,
  RestaurantUser,
  StaffAuthorization,
  StaffInvitation,
  UserRole,
} from '../src/types/index.js';

interface FirebaseAppletConfig {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId?: string;
}

const VALID_ROLES = new Set<UserRole>(['OWNER', 'MANAGER', 'STOREKEEPER', 'DEPARTMENT_STAFF']);

function loadFirebaseConfig(): FirebaseAppletConfig | null {
  const candidates: string[] = [path.resolve(process.cwd(), 'firebase-applet-config.json')];
  try {
    const currentFile = fileURLToPath(import.meta.url);
    candidates.push(path.resolve(path.dirname(currentFile), '..', 'firebase-applet-config.json'));
    candidates.push(path.resolve(path.dirname(currentFile), '..', '..', 'firebase-applet-config.json'));
  } catch {
    // Ignore when import.meta.url is unavailable
  }

  for (const configPath of candidates) {
    try {
      if (!fs.existsSync(configPath)) continue;
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (raw?.projectId && raw?.apiKey) {
        return {
          projectId: String(raw.projectId),
          apiKey: String(raw.apiKey),
          firestoreDatabaseId: raw.firestoreDatabaseId
            ? String(raw.firestoreDatabaseId)
            : '(default)',
        };
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function sha256HexNode(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function buildEmailLookupIdSync(email: string): string {
  return `email_${sha256HexNode(normalizeEmailAddress(email))}`;
}

function buildPhoneLookupIdSync(e164: string): string {
  return `phone_${sha256HexNode(e164.trim())}`;
}

function generateDocId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

export interface VerifiedFirebaseIdentity {
  uid: string;
  email: string;
  emailVerified: boolean;
  phoneNumber: string;
  displayName: string;
  createdAtMs: number | null;
  lastLoginAtMs: number | null;
  hasPhoneProvider: boolean;
}

export interface TeamCoreDependencies {
  fetchImpl?: typeof fetch;
  verifyFirebaseToken?: (idToken: string) => Promise<VerifiedFirebaseIdentity | null>;
  createFirestoreAdapter?: (idToken: string) => TeamFirestoreAdapter;
  nowMs?: () => number;
}

function createRestFirestoreAdapter(
  config: FirebaseAppletConfig,
  idToken: string,
  fetchImpl: typeof fetch
): TeamFirestoreAdapter {
  const dbId = config.firestoreDatabaseId || '(default)';
  const baseUrl = `https://firestore.googleapis.com/v1/projects/${config.projectId}/databases/${dbId}/documents`;

  return {
    async getDocument(docPath: string): Promise<Record<string, any> | null> {
      const res = await fetchImpl(`${baseUrl}/${docPath}`, {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (res.status === 404) return null;
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore GET ${docPath} failed (${res.status}): ${text}`);
      }
      const doc = await res.json();
      const id = doc.name ? String(doc.name).split('/').pop() : docPath.split('/').pop();
      return { id, ...fromFirestoreFields(doc.fields || {}) };
    },

    async listCollection(collectionPath: string): Promise<FirestoreDocEntry[]> {
      const results: FirestoreDocEntry[] = [];
      let pageToken: string | undefined;

      do {
        const qs = new URLSearchParams({ pageSize: '200' });
        if (pageToken) qs.set('pageToken', pageToken);
        const res = await fetchImpl(`${baseUrl}/${collectionPath}?${qs.toString()}`, {
          headers: { Authorization: `Bearer ${idToken}` },
        });
        if (res.status === 404) return results;
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`Firestore LIST ${collectionPath} failed (${res.status}): ${text}`);
        }
        const payload = await res.json();
        const docs: any[] = Array.isArray(payload.documents) ? payload.documents : [];
        for (const doc of docs) {
          const id = String(doc.name || '').split('/').pop() || '';
          results.push({
            id,
            data: { id, ...fromFirestoreFields(doc.fields || {}) },
          });
        }
        pageToken = typeof payload.nextPageToken === 'string' ? payload.nextPageToken : undefined;
      } while (pageToken);

      return results;
    },

    async setDocument(docPath: string, data: Record<string, unknown>, merge = false): Promise<void> {
      let url = `${baseUrl}/${docPath}`;
      if (merge) {
        const keys = Object.keys(data);
        if (keys.length === 0) return;
        const mask = keys
          .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
          .join('&');
        url = `${url}?${mask}`;
      }
      const res = await fetchImpl(url, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${idToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ fields: toFirestoreFields(data) }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore PATCH ${docPath} failed (${res.status}): ${text}`);
      }
    },

    async deleteDocument(docPath: string): Promise<void> {
      const res = await fetchImpl(`${baseUrl}/${docPath}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (res.status === 404) return;
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Firestore DELETE ${docPath} failed (${res.status}): ${text}`);
      }
    },
  };
}

async function defaultVerifyFirebaseToken(
  idToken: string,
  config: FirebaseAppletConfig,
  fetchImpl: typeof fetch
): Promise<VerifiedFirebaseIdentity | null> {
  if (!idToken || typeof idToken !== 'string' || idToken.length < 20) return null;
  try {
    const res = await fetchImpl(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(config.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const user = Array.isArray(data?.users) ? data.users[0] : null;
    if (!user?.localId) return null;

    const providers: any[] = Array.isArray(user.providerUserInfo) ? user.providerUserInfo : [];
    const hasPhoneProvider =
      Boolean(user.phoneNumber) ||
      providers.some((p) => String(p?.providerId || '').toLowerCase() === 'phone');

    const createdAtNum = user.createdAt ? Number(user.createdAt) : NaN;
    const lastLoginNum = user.lastLoginAt ? Number(user.lastLoginAt) : NaN;

    return {
      uid: String(user.localId),
      email: normalizeEmailAddress(user.email || ''),
      emailVerified: Boolean(user.emailVerified),
      phoneNumber: typeof user.phoneNumber === 'string' ? user.phoneNumber.trim() : '',
      displayName: String(user.displayName || '').trim(),
      createdAtMs: Number.isFinite(createdAtNum) ? createdAtNum : null,
      lastLoginAtMs: Number.isFinite(lastLoginNum) ? lastLoginNum : null,
      hasPhoneProvider,
    };
  } catch {
    return null;
  }
}

function canCallerAssignRole(
  callerRole: UserRole,
  targetRole: UserRole
): { allowed: boolean; error?: string } {
  if (callerRole === 'OWNER') {
    return { allowed: true };
  }
  if (callerRole === 'MANAGER') {
    if (targetRole === 'OWNER' || targetRole === 'MANAGER') {
      return {
        allowed: false,
        error: 'Managers can only assign Storekeeper or Department Staff roles.',
      };
    }
    return { allowed: true };
  }
  return {
    allowed: false,
    error: 'Only authorized Owners or Managers can add team members.',
  };
}

function sanitizeCustomPermissions(raw: unknown): CustomPermissionsMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: CustomPermissionsMap = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'boolean' && /^[a-z0-9_]{2,64}$/.test(k)) {
      (out as Record<string, boolean>)[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createTeamCore(deps: TeamCoreDependencies = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const nowMs = deps.nowMs || (() => Date.now());
  const router = express.Router();

  router.use(express.json({ limit: '512kb' }));

  async function verifyToken(idToken: string): Promise<{
    identity: VerifiedFirebaseIdentity | null;
    config: FirebaseAppletConfig | null;
  }> {
    const config = loadFirebaseConfig();
    const identity = deps.verifyFirebaseToken
      ? await deps.verifyFirebaseToken(idToken)
      : config
      ? await defaultVerifyFirebaseToken(idToken, config, fetchImpl)
      : null;
    return { identity, config };
  }

  function makeDbAdapter(idToken: string, config: FirebaseAppletConfig | null): TeamFirestoreAdapter | null {
    if (deps.createFirestoreAdapter) return deps.createFirestoreAdapter(idToken);
    if (!config) return null;
    return createRestFirestoreAdapter(config, idToken, fetchImpl);
  }

  async function authenticateCaller(req: Request): Promise<
    | {
        ok: true;
        caller: VerifiedFirebaseIdentity;
        ownerIdToken: string;
        ownerDb: TeamFirestoreAdapter;
        config: FirebaseAppletConfig | null;
      }
    | { ok: false; status: number; code: string; error: string }
  > {
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1]) {
      return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    const ownerIdToken = match[1].trim();
    const { identity, config } = await verifyToken(ownerIdToken);
    if (!identity) {
      return {
        ok: false,
        status: 401,
        code: 'INVALID_TOKEN',
        error: 'Session expired or invalid. Please sign in again.',
      };
    }

    const ownerDb = makeDbAdapter(ownerIdToken, config);
    if (!ownerDb) {
      return { ok: false, status: 500, code: 'CONFIG_ERROR', error: 'Firebase configuration unavailable.' };
    }

    return { ok: true, caller: identity, ownerIdToken, ownerDb, config };
  }

  async function resolveCallerTenantAuthority(
    ownerDb: TeamFirestoreAdapter,
    restaurantId: string,
    caller: VerifiedFirebaseIdentity
  ): Promise<
    | {
        ok: true;
        restaurant: Record<string, any>;
        callerRole: UserRole;
        callerName: string;
      }
    | { ok: false; status: number; code: string; error: string }
  > {
    const restaurant = await ownerDb.getDocument(`restaurants/${restaurantId}`);
    if (!restaurant) {
      return { ok: false, status: 404, code: 'RESTAURANT_NOT_FOUND', error: 'Restaurant not found.' };
    }

    const isDeleted =
      restaurant.isDeleted === true ||
      String(restaurant.accountStatus || '').toUpperCase() === 'DELETED';
    if (isDeleted) {
      return {
        ok: false,
        status: 403,
        code: 'RESTAURANT_INACTIVE',
        error: 'This restaurant account is inactive.',
      };
    }

    const memberDoc = await ownerDb.getDocument(`restaurants/${restaurantId}/users/${caller.uid}`);
    const isRootOwner = restaurant.ownerUid === caller.uid;

    const isActiveMember =
      Boolean(memberDoc) &&
      String(memberDoc?.status || 'ACTIVE').toUpperCase() !== 'SUSPENDED' &&
      String(memberDoc?.accountStatus || 'ACTIVE').toUpperCase() !== 'SUSPENDED' &&
      String(memberDoc?.status || 'ACTIVE').toUpperCase() !== 'INACTIVE' &&
      memberDoc?.isActive !== false;

    const rawRole = isRootOwner
      ? 'OWNER'
      : isActiveMember
      ? (String(memberDoc?.role || '').toUpperCase() as UserRole)
      : null;

    if (!rawRole || !VALID_ROLES.has(rawRole)) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN_TENANT',
        error: 'You do not have permission to manage team members for this restaurant.',
      };
    }

    const effectivePerms = resolveEffectivePermissions(rawRole, memberDoc?.permissions);
    const hasManageTeam = rawRole === 'OWNER' || (rawRole === 'MANAGER' && effectivePerms.manage_team);

    if (!hasManageTeam) {
      return {
        ok: false,
        status: 403,
        code: 'FORBIDDEN_ROLE',
        error: 'Only authorized Owners or Managers can add team members.',
      };
    }

    const callerName =
      String(memberDoc?.name || caller.displayName || caller.email || 'Authorized Manager').trim();

    return {
      ok: true,
      restaurant,
      callerRole: rawRole,
      callerName,
    };
  }

  async function findDuplicateInRestaurant(
    ownerDb: TeamFirestoreAdapter,
    restaurantId: string,
    restaurant: Record<string, any>,
    identifiers: { uid?: string | null; email?: string; phone?: string }
  ): Promise<{ isDuplicate: boolean; existingName?: string | null }> {
    const targetUid = identifiers.uid ? identifiers.uid.trim() : '';
    const normEmail = normalizeEmailAddress(identifiers.email || '');
    const normPhone = identifiers.phone ? identifiers.phone.trim() : '';

    if (targetUid && restaurant.ownerUid === targetUid) {
      return { isDuplicate: true, existingName: 'Restaurant Owner' };
    }

    const [usersEntries, authEntries, invEntries] = await Promise.all([
      ownerDb.listCollection(`restaurants/${restaurantId}/users`).catch(() => []),
      ownerDb.listCollection(`restaurants/${restaurantId}/authorizations`).catch(() => []),
      ownerDb.listCollection(`restaurants/${restaurantId}/invitations`).catch(() => []),
    ]);

    const matches = (cand: Record<string, any>, docId?: string): boolean => {
      if (targetUid) {
        if (
          docId === targetUid ||
          cand.uid === targetUid ||
          cand.attachedUid === targetUid ||
          cand.targetUid === targetUid
        ) {
          return true;
        }
      }
      if (normEmail && normalizeEmailAddress(cand.email) === normEmail) {
        return true;
      }
      if (normPhone && cand.phone) {
        const candPhone = normalizePhoneE164Loose(String(cand.phone));
        if (candPhone.valid && candPhone.e164 === normPhone) return true;
      }
      return false;
    };

    const userHit = usersEntries.find((e) => matches(e.data, e.id));
    if (userHit) {
      return { isDuplicate: true, existingName: userHit.data?.name || null };
    }

    const authHit = authEntries.find((e) => matches(e.data, e.id));
    if (authHit) {
      return { isDuplicate: true, existingName: authHit.data?.fullName || null };
    }

    const invHit = invEntries.find(
      (e) =>
        (e.data?.status === 'PENDING' || e.data?.status === 'ACCEPTED') && matches(e.data, e.id)
    );
    if (invHit) {
      return { isDuplicate: true, existingName: invHit.data?.fullName || null };
    }

    return { isDuplicate: false };
  }

  /**
   * Records cryptographic Firebase Phone OTP proof + ensures root user profile & accountDirectory
   * exist without EVER modifying existing owner or other-restaurant memberships.
   */
  async function persistPhoneVerificationProofAndInspectUser(params: {
    memberDb: TeamFirestoreAdapter;
    ownerDb: TeamFirestoreAdapter;
    verifiedUser: VerifiedFirebaseIdentity;
    verifiedPhone: string;
    restaurantId: string;
    fallbackName?: string;
    nowIso: string;
  }): Promise<{
    isExistingAccount: boolean;
    belongsToOtherRestaurant: boolean;
    existingDisplayName: string | null;
    existingRestaurantIds: string[];
  }> {
    const { memberDb, ownerDb, verifiedUser, verifiedPhone, restaurantId, fallbackName, nowIso } = params;

    // 1. Write /phoneOtpVerifications/{uid} as the verified phone holder (enforced by firestore.rules matchesAuthPhone)
    const proof: PhoneOtpVerificationProof = {
      uid: verifiedUser.uid,
      phone: verifiedPhone,
      verifiedAt: nowIso,
      method: 'FIREBASE_PHONE_OTP',
      lastVerifiedRestaurantId: restaurantId,
    };
    await memberDb.setDocument(`phoneOtpVerifications/${verifiedUser.uid}`, proof as any, false);

    // 2. Inspect existing root /users/{uid} profile (read as the verified user)
    let existingRootProfile: Record<string, any> | null = null;
    try {
      existingRootProfile = await memberDb.getDocument(`users/${verifiedUser.uid}`);
    } catch {
      existingRootProfile = null;
    }

    // Also inspect /accountDirectory for this UID and phone (read as owner)
    const phoneLookupId = buildPhoneLookupIdSync(verifiedPhone);
    const uidLookupId = buildUidLookupId(verifiedUser.uid);
    const [dirByPhone, dirByUid] = await Promise.all([
      ownerDb.getDocument(`accountDirectory/${phoneLookupId}`).catch(() => null),
      ownerDb.getDocument(`accountDirectory/${uidLookupId}`).catch(() => null),
    ]);

    const existingRestaurantIds: string[] = Array.isArray(existingRootProfile?.restaurantIds)
      ? existingRootProfile!.restaurantIds.filter((id: unknown) => typeof id === 'string' && id.trim().length > 0)
      : [];

    const hasOtherRestaurantInProfile = existingRestaurantIds.some((id) => id !== restaurantId);
    const hasOtherRestaurantInDir =
      Boolean(dirByPhone?.belongsToAnyRestaurant || (dirByPhone?.restaurantCount ?? 0) > 0) ||
      Boolean(dirByUid?.belongsToAnyRestaurant || (dirByUid?.restaurantCount ?? 0) > 0);

    // Detect if Firebase Auth account already existed before this OTP verification (created > 20s before lastLogin or already has profile/directory)
    const existedInFirebaseAuth =
      Boolean(existingRootProfile) ||
      Boolean(dirByPhone?.hasAccount || dirByUid?.hasAccount) ||
      (verifiedUser.createdAtMs !== null &&
        verifiedUser.lastLoginAtMs !== null &&
        verifiedUser.lastLoginAtMs - verifiedUser.createdAtMs > 15_000);

    const existingDisplayName =
      (existingRootProfile?.name && String(existingRootProfile.name).trim()) ||
      (dirByPhone?.displayName && String(dirByPhone.displayName).trim()) ||
      (dirByUid?.displayName && String(dirByUid.displayName).trim()) ||
      (verifiedUser.displayName && verifiedUser.displayName.trim()) ||
      null;

    // 3. Create minimal root /users/{uid} ONLY if it does not already exist (never overwrite existing profile!)
    if (!existingRootProfile) {
      const safeName = (fallbackName || verifiedUser.displayName || 'Staff User').trim().slice(0, 80);
      await memberDb
        .setDocument(
          `users/${verifiedUser.uid}`,
          {
            uid: verifiedUser.uid,
            name: safeName,
            email: verifiedUser.email || '',
            phone: verifiedPhone,
            photoURL: '',
            createdAt: nowIso,
            lastLoginAt: nowIso,
            accountStatus: 'active',
            restaurantIds: [],
          },
          false
        )
        .catch(() => {
          // Non-fatal: AuthContext also ensures root profile on first login
        });
    }

    // 4. Upsert /accountDirectory entries for UID and phone (preserving existing restaurantCount)
    const existingCount = Math.max(
      existingRestaurantIds.length,
      Number(dirByPhone?.restaurantCount || 0),
      Number(dirByUid?.restaurantCount || 0)
    );
    const safeDirName = (existingDisplayName || fallbackName || 'STOQO User').trim().slice(0, 80);

    for (const lookupId of [uidLookupId, phoneLookupId]) {
      const entry: AccountDirectoryEntry = {
        lookupId,
        uid: verifiedUser.uid,
        displayName: safeDirName,
        hasAccount: true,
        belongsToAnyRestaurant: existingCount > 0 || hasOtherRestaurantInDir,
        restaurantCount: existingCount,
        updatedAt: nowIso,
      };
      await memberDb.setDocument(`accountDirectory/${lookupId}`, entry as any, false).catch(() => {});
    }

    return {
      isExistingAccount: existedInFirebaseAuth,
      belongsToOtherRestaurant: hasOtherRestaurantInProfile || hasOtherRestaurantInDir,
      existingDisplayName,
      existingRestaurantIds,
    };
  }

  // ============================================================================
  // 1. POST /verify-phone-otp
  //    Validates a staff member's Firebase Phone Auth ID token (obtained after real
  //    OTP verification on the isolated secondary Firebase Auth app), checks
  //    existing account & duplicate status, and persists cryptographic OTP proof.
  // ============================================================================
  router.post('/verify-phone-otp', async (req: Request, res: Response) => {
    try {
      const authRes = await authenticateCaller(req);
      if ('error' in authRes) {
        return res.status(authRes.status).json({ code: authRes.code, error: authRes.error });
      }

      const { restaurantId, phone, countryCode, memberPhoneIdToken, fullName } = req.body || {};

      if (!isValidTenantId(restaurantId)) {
        return res.status(400).json({ code: 'INVALID_RESTAURANT', error: 'Valid restaurantId is required.' });
      }

      const authority = await resolveCallerTenantAuthority(authRes.ownerDb, restaurantId, authRes.caller);
      if ('error' in authority) {
        return res.status(authority.status).json({ code: authority.code, error: authority.error });
      }

      const phoneCheck = normalizePhoneE164Loose(
        typeof phone === 'string' ? phone : '',
        (countryCode as CountryDialOption['code']) || 'IN'
      );
      if (!phoneCheck.valid || !phoneCheck.e164) {
        return res.status(400).json({
          code: 'INVALID_PHONE',
          error: phoneCheck.error || 'Please enter a valid mobile number.',
        });
      }

      if (typeof memberPhoneIdToken !== 'string' || memberPhoneIdToken.trim().length < 20) {
        return res.status(403).json({
          code: 'PHONE_OTP_REQUIRED',
          error: 'Valid Firebase Phone OTP verification is required before proceeding.',
        });
      }

      const { identity: verifiedMember } = await verifyToken(memberPhoneIdToken.trim());
      if (!verifiedMember || !verifiedMember.hasPhoneProvider || !verifiedMember.phoneNumber) {
        return res.status(403).json({
          code: 'INVALID_PHONE_OTP_PROOF',
          error: 'Mobile OTP verification could not be confirmed. Please request a fresh OTP and try again.',
        });
      }

      const tokenPhoneNorm = normalizePhoneE164Loose(verifiedMember.phoneNumber);
      const normalizedTokenPhone = tokenPhoneNorm.valid ? tokenPhoneNorm.e164 : verifiedMember.phoneNumber;
      if (normalizedTokenPhone !== phoneCheck.e164) {
        return res.status(403).json({
          code: 'PHONE_OTP_MISMATCH',
          error: 'Verified mobile number does not match the entered number. Please re-verify OTP.',
        });
      }

      // Check duplicate in THIS restaurant BEFORE allowing authorization
      const duplicateCheck = await findDuplicateInRestaurant(
        authRes.ownerDb,
        restaurantId,
        authority.restaurant,
        {
          uid: verifiedMember.uid,
          phone: phoneCheck.e164,
          email: verifiedMember.email || undefined,
        }
      );

      if (duplicateCheck.isDuplicate) {
        return res.status(409).json({
          code: 'ALREADY_IN_RESTAURANT',
          error: 'Member already exists',
          message: 'Member already exists in this restaurant.',
        });
      }

      const memberDb = makeDbAdapter(memberPhoneIdToken.trim(), authRes.config);
      if (!memberDb) {
        return res.status(500).json({ code: 'CONFIG_ERROR', error: 'Firebase configuration unavailable.' });
      }

      const nowIso = new Date(nowMs()).toISOString();
      const canonicalVerifiedPhone = verifiedMember.phoneNumber || phoneCheck.e164;
      const inspection = await persistPhoneVerificationProofAndInspectUser({
        memberDb,
        ownerDb: authRes.ownerDb,
        verifiedUser: verifiedMember,
        verifiedPhone: canonicalVerifiedPhone,
        restaurantId,
        fallbackName: typeof fullName === 'string' ? fullName : undefined,
        nowIso,
      });

      return res.json({
        ok: true,
        verified: true,
        verifiedUid: verifiedMember.uid,
        verifiedPhone: canonicalVerifiedPhone,
        displayName: inspection.existingDisplayName,
        isExistingAccount: inspection.isExistingAccount,
        belongsToOtherRestaurant: inspection.belongsToOtherRestaurant,
        verifiedAt: nowIso,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      const isPermissionDenied = msg.includes('(403)') || msg.includes('PERMISSION_DENIED');
      console.error(
        'POST /api/team/verify-phone-otp error:',
        isPermissionDenied ? 'FIRESTORE_PERMISSION_DENIED' : msg.slice(0, 240)
      );
      if (isPermissionDenied) {
        return res.status(403).json({
          code: 'OTP_PROOF_PERMISSION_DENIED',
          error: 'Unable to record mobile OTP verification proof due to Firestore permissions.',
        });
      }
      return res.status(500).json({
        code: 'OTP_PROOF_FAILED',
        error: 'Unable to confirm mobile OTP verification. Please try again.',
      });
    }
  });

  // ============================================================================
  // 2. POST /authorize-member
  //    Authorizes a team member for a restaurant using:
  //      - Mobile Number only (STRICTLY requires verified Firebase Phone OTP)
  //      - Email Address only
  //      - Both Mobile Number + Email Address (STRICTLY requires verified Phone OTP)
  //    Enforces RBAC, tenant isolation, duplicate blocking, and multi-restaurant support.
  // ============================================================================
  router.post('/authorize-member', async (req: Request, res: Response) => {
    try {
      const authRes = await authenticateCaller(req);
      if ('error' in authRes) {
        return res.status(authRes.status).json({ code: authRes.code, error: authRes.error });
      }

      const {
        restaurantId,
        fullName: rawFullName,
        phone: rawPhone,
        email: rawEmail,
        countryCode,
        role: rawRole,
        departmentId,
        departmentName,
        permissions: rawPermissions,
        confirmExistingAccount,
        memberPhoneIdToken,
      } = req.body || {};

      if (!isValidTenantId(restaurantId)) {
        return res.status(400).json({ code: 'INVALID_RESTAURANT', error: 'Valid restaurantId is required.' });
      }

      const authority = await resolveCallerTenantAuthority(authRes.ownerDb, restaurantId, authRes.caller);
      if ('error' in authority) {
        return res.status(authority.status).json({ code: authority.code, error: authority.error });
      }

      const fullName = typeof rawFullName === 'string' ? rawFullName.trim() : '';
      if (!fullName || fullName.length < 2 || fullName.length > 100) {
        return res.status(400).json({
          code: 'INVALID_NAME',
          error: 'Staff Full Name is required (2–100 characters).',
        });
      }

      const role = String(rawRole || '').toUpperCase() as UserRole;
      if (!VALID_ROLES.has(role)) {
        return res.status(400).json({ code: 'INVALID_ROLE', error: 'Invalid staff role specified.' });
      }

      const roleCheck = canCallerAssignRole(authority.callerRole, role);
      if (!roleCheck.allowed) {
        return res.status(403).json({ code: 'FORBIDDEN_ROLE_ASSIGNMENT', error: roleCheck.error });
      }

      // Normalize optional Email
      const emailInput = typeof rawEmail === 'string' ? rawEmail.trim() : '';
      const normalizedEmail = emailInput ? normalizeEmailAddress(emailInput) : '';
      if (normalizedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
        return res.status(400).json({ code: 'INVALID_EMAIL', error: 'Please enter a valid email address.' });
      }

      // Normalize optional Mobile Number
      const phoneInput = typeof rawPhone === 'string' ? rawPhone.trim() : '';
      let normalizedPhone = '';
      if (phoneInput) {
        const phoneCheck = normalizePhoneE164Loose(
          phoneInput,
          (countryCode as CountryDialOption['code']) || 'IN'
        );
        if (!phoneCheck.valid || !phoneCheck.e164) {
          return res.status(400).json({
            code: 'INVALID_PHONE',
            error: phoneCheck.error || 'Please enter a valid mobile number.',
          });
        }
        normalizedPhone = phoneCheck.e164;
      }

      // At least one contact method must be provided
      if (!normalizedPhone && !normalizedEmail) {
        return res.status(400).json({
          code: 'CONTACT_REQUIRED',
          error: 'Please provide a Mobile Number, an Email Address, or both.',
        });
      }

      const nowIso = new Date(nowMs()).toISOString();
      let resolvedUid: string | null = null;
      let phoneVerifiedAt: string | undefined;
      let phoneVerificationMethod: 'FIREBASE_PHONE_OTP' | undefined;
      let isExistingAccount = false;
      let belongsToOtherRestaurant = false;
      let memberDb: TeamFirestoreAdapter | null = null;
      let existingRestaurantIds: string[] = [];

      // STRICT SECURITY GATE: If a mobile number is provided, Firebase Phone OTP MUST be verified!
      if (normalizedPhone) {
        if (typeof memberPhoneIdToken !== 'string' || memberPhoneIdToken.trim().length < 20) {
          return res.status(403).json({
            code: 'PHONE_OTP_REQUIRED',
            error: 'Mobile number must be verified via Firebase OTP before granting access.',
          });
        }

        const { identity: verifiedMember } = await verifyToken(memberPhoneIdToken.trim());
        if (!verifiedMember || !verifiedMember.hasPhoneProvider || !verifiedMember.phoneNumber) {
          return res.status(403).json({
            code: 'INVALID_PHONE_OTP_PROOF',
            error: 'Mobile OTP verification is invalid or expired. Please verify OTP again.',
          });
        }

        const tokenPhoneNorm = normalizePhoneE164Loose(verifiedMember.phoneNumber);
        const normalizedTokenPhone = tokenPhoneNorm.valid ? tokenPhoneNorm.e164 : verifiedMember.phoneNumber;
        if (normalizedTokenPhone !== normalizedPhone) {
          return res.status(403).json({
            code: 'PHONE_OTP_MISMATCH',
            error: 'Verified mobile number does not match the submitted mobile number. Please re-verify OTP.',
          });
        }

        memberDb = makeDbAdapter(memberPhoneIdToken.trim(), authRes.config);
        if (!memberDb) {
          return res.status(500).json({ code: 'CONFIG_ERROR', error: 'Firebase configuration unavailable.' });
        }

        const inspection = await persistPhoneVerificationProofAndInspectUser({
          memberDb,
          ownerDb: authRes.ownerDb,
          verifiedUser: verifiedMember,
          verifiedPhone: normalizedPhone,
          restaurantId,
          fallbackName: fullName,
          nowIso,
        });

        resolvedUid = verifiedMember.uid;
        phoneVerifiedAt = nowIso;
        phoneVerificationMethod = 'FIREBASE_PHONE_OTP';
        isExistingAccount = inspection.isExistingAccount;
        belongsToOtherRestaurant = inspection.belongsToOtherRestaurant;
        existingRestaurantIds = inspection.existingRestaurantIds;
      } else if (normalizedEmail) {
        // Email-only flow: inspect privacy-preserving /accountDirectory
        const emailLookupId = buildEmailLookupIdSync(normalizedEmail);
        const dirEntry = await authRes.ownerDb
          .getDocument(`accountDirectory/${emailLookupId}`)
          .catch(() => null);
        if (dirEntry && dirEntry.hasAccount && dirEntry.uid) {
          resolvedUid = String(dirEntry.uid);
          isExistingAccount = true;
          belongsToOtherRestaurant =
            Boolean(dirEntry.belongsToAnyRestaurant) || Number(dirEntry.restaurantCount || 0) > 0;
        }
      }

      // Duplicate check in THIS restaurant (checks UID, phone, and email — never modifies existing owner/member!)
      const duplicateCheck = await findDuplicateInRestaurant(
        authRes.ownerDb,
        restaurantId,
        authority.restaurant,
        {
          uid: resolvedUid,
          email: normalizedEmail,
          phone: normalizedPhone,
        }
      );

      if (duplicateCheck.isDuplicate) {
        return res.status(409).json({
          code: 'ALREADY_IN_RESTAURANT',
          error: 'Member already exists',
          message: 'Member already exists in this restaurant.',
        });
      }

      // For email-only multi-restaurant links, require explicit owner confirmation
      if (!normalizedPhone && belongsToOtherRestaurant && confirmExistingAccount !== true) {
        return res.status(409).json({
          code: 'EXISTS_OTHER_RESTAURANT',
          requiresExistingAccountConfirmation: true,
          resolvedUid,
          error: 'This user already has a STOQO account and belongs to another restaurant.',
        });
      }

      // Validate optional departmentId against this restaurant's departments (tenant isolation)
      let safeDeptId: string | null = null;
      let safeDeptName: string | null = null;
      if (typeof departmentId === 'string' && departmentId.trim()) {
        const deptDoc = await authRes.ownerDb
          .getDocument(`restaurants/${restaurantId}/departments/${departmentId.trim()}`)
          .catch(() => null);
        if (!deptDoc) {
          return res.status(400).json({
            code: 'INVALID_DEPARTMENT',
            error: 'Selected department does not exist in this restaurant.',
          });
        }
        safeDeptId = departmentId.trim();
        safeDeptName = String(deptDoc.name || departmentName || '').trim() || null;
      }

      const sanitizedPerms = sanitizeCustomPermissions(rawPermissions);
      const membershipStatus: 'ACTIVE' | 'INVITED' = resolvedUid ? 'ACTIVE' : 'INVITED';
      const authId = generateDocId('auth');

      // 1. Write StaffAuthorization (enforced by Firestore rules including hasVerifiedPhoneOtpProof when phone is present)
      const authData: StaffAuthorization = {
        id: authId,
        restaurantId,
        restaurantName: String(authority.restaurant.name || 'Restaurant'),
        email: normalizedEmail,
        ...(normalizedPhone ? { phone: normalizedPhone } : {}),
        ...(phoneVerifiedAt ? { phoneVerifiedAt } : {}),
        ...(phoneVerificationMethod ? { phoneVerificationMethod } : {}),
        ...(resolvedUid ? { targetUid: resolvedUid, attachedUid: resolvedUid } : {}),
        fullName,
        role,
        ...(sanitizedPerms ? { permissions: sanitizedPerms } : {}),
        departmentId: safeDeptId,
        departmentName: safeDeptName,
        status: membershipStatus,
        accountStatus: 'ACTIVE',
        authorizedByUid: authRes.caller.uid,
        authorizedByName: authority.callerName,
        authorizedByRole: authority.callerRole,
        authorizedAt: nowIso,
        invitedAt: nowIso,
      };
      await authRes.ownerDb.setDocument(
        `restaurants/${restaurantId}/authorizations/${authId}`,
        authData as any,
        false
      );

      // 2. If resolvedUid is known (ALL OTP-verified mobile users + existing email accounts),
      //    activate their independent membership doc in restaurants/{restaurantId}/users/{resolvedUid}
      if (resolvedUid) {
        const memberDoc: RestaurantUser = {
          uid: resolvedUid,
          name: fullName,
          ...(normalizedEmail ? { email: normalizedEmail } : {}),
          ...(normalizedPhone ? { phone: normalizedPhone } : {}),
          ...(phoneVerifiedAt ? { phoneVerifiedAt } : {}),
          ...(phoneVerificationMethod ? { phoneVerificationMethod } : {}),
          role,
          ...(sanitizedPerms ? { permissions: sanitizedPerms } : {}),
          departmentId: safeDeptId,
          departmentName: safeDeptName,
          restaurantId,
          status: 'ACTIVE',
          accountStatus: 'ACTIVE',
          authorizedByUid: authRes.caller.uid,
          authorizedByName: authority.callerName,
          authorizedAt: nowIso,
          authorizationId: authId,
          createdAt: nowIso,
        };
        await authRes.ownerDb.setDocument(
          `restaurants/${restaurantId}/users/${resolvedUid}`,
          memberDoc as any,
          false
        );
      }

      // 3. Index /accountLinks so the member immediately discovers this restaurant upon Mobile OTP or Google login
      const linkTargets: string[] = [];
      if (resolvedUid) linkTargets.push(buildUidLookupId(resolvedUid));
      if (normalizedPhone) linkTargets.push(buildPhoneLookupIdSync(normalizedPhone));
      if (normalizedEmail) linkTargets.push(buildEmailLookupIdSync(normalizedEmail));

      for (const lookupId of linkTargets) {
        await authRes.ownerDb
          .setDocument(
            `accountLinks/${lookupId}/restaurants/${restaurantId}`,
            {
              lookupId,
              restaurantId,
              authorizationId: authId,
              email: normalizedEmail,
              phone: normalizedPhone,
              targetUid: resolvedUid || null,
              role,
              status: membershipStatus,
              accountStatus: 'ACTIVE',
              updatedAt: nowIso,
            },
            false
          )
          .catch(() => {});
      }

      // 4. If OTP-verified phone user, append restaurantId to their root /users/{uid}.restaurantIds
      //    (preserving ALL existing restaurants and profile fields!) and refresh /accountDirectory count
      if (resolvedUid && memberDb) {
        const mergedRestaurantIds = Array.from(new Set([...existingRestaurantIds, restaurantId]));
        await memberDb
          .setDocument(
            `users/${resolvedUid}`,
            {
              restaurantIds: mergedRestaurantIds,
            },
            true
          )
          .catch(() => {});

        const dirLookups = [buildUidLookupId(resolvedUid)];
        if (normalizedPhone) dirLookups.push(buildPhoneLookupIdSync(normalizedPhone));
        for (const lookupId of dirLookups) {
          await memberDb
            .setDocument(
              `accountDirectory/${lookupId}`,
              {
                lookupId,
                uid: resolvedUid,
                displayName: fullName.slice(0, 80),
                hasAccount: true,
                belongsToAnyRestaurant: true,
                restaurantCount: mergedRestaurantIds.length,
                updatedAt: nowIso,
              },
              false
            )
            .catch(() => {});
        }
      }

      // 5. Immutable Audit Log (NEVER logs tokens or OTP codes)
      const auditId = generateDocId('aud');
      const contactSummary = [normalizedPhone, normalizedEmail].filter(Boolean).join(' / ');
      const auditAction = normalizedPhone
        ? 'TEAM_MEMBER_PHONE_OTP_AUTHORIZED'
        : isExistingAccount
        ? 'TEAM_MEMBER_LINKED'
        : 'TEAM_MEMBER_INVITED';

      const auditData: AuditLog = {
        id: auditId,
        actorUid: authRes.caller.uid,
        actorName: authority.callerName,
        actorRole: authority.callerRole,
        action: auditAction,
        entity: 'TeamMember',
        entityId: resolvedUid || authId,
        details: `${
          normalizedPhone
            ? 'Verified via Firebase Phone OTP and authorized'
            : isExistingAccount
            ? 'Authorized existing STOQO user'
            : 'Invited new team member'
        } ${fullName} (${contactSummary}) with role ${role}${
          safeDeptName ? ` in ${safeDeptName}` : ''
        }`,
        targetEmail: normalizedEmail,
        targetRole: role,
        department: safeDeptName || 'All Departments',
        restaurantId,
        createdAt: nowIso,
      };
      await authRes.ownerDb.setDocument(
        `restaurants/${restaurantId}/auditLogs/${auditId}`,
        auditData as any,
        false
      );

      return res.json({
        ok: true,
        memberId: resolvedUid || authId,
        authorizationId: authId,
        resolvedUid,
        membershipStatus,
        isExistingAccount,
        belongsToOtherRestaurant,
        phoneVerified: Boolean(normalizedPhone),
      });
    } catch (err) {
      console.error('POST /api/team/authorize-member error:', err instanceof Error ? err.message : 'Unknown error');
      return res.status(500).json({
        code: 'AUTHORIZE_MEMBER_FAILED',
        error: err instanceof Error ? err.message : 'Unable to authorize team member. Please try again.',
      });
    }
  });

  return { teamRouter: router };
}

export function createTeamExpressApp(deps: TeamCoreDependencies = {}) {
  const app = express();
  app.set('trust proxy', 1);
  const { teamRouter } = createTeamCore(deps);
  app.use('/api/team', teamRouter);
  app.use('/team', teamRouter);
  app.use('/', teamRouter);
  return app;
}
