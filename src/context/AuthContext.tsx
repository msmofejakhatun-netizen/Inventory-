import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  User as FirebaseUser,
  onAuthStateChanged,
  signInWithPopup,
  GoogleAuthProvider,
  signOut,
  RecaptchaVerifier,
  signInWithPhoneNumber,
  ConfirmationResult,
  deleteUser,
  updateProfile,
} from 'firebase/auth';
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  onSnapshot,
  collection,
  getDocs,
  query,
  where,
  limit,
  collectionGroup,
} from 'firebase/firestore';
import { auth, db, validateFirebaseConnection } from '../firebase/config';
import { handleFirestoreError, OperationType } from '../firebase/errorHandler';
import {
  UserProfile,
  Restaurant,
  RestaurantUser,
  StaffAuthorization,
  UserRole,
  AuditLog,
  Subscription,
} from '../types';
import { syncUserAuthorizations, upsertAccountDirectoryEntries } from '../services/restaurantService';
import { validateDisplayName } from '../utils/profileValidation';
import {
  evaluateSubscriptionEntitlement,
  type SubscriptionEntitlement,
} from '../utils/subscriptionEntitlement';
import {
  PermissionKey,
  RolePermissionsMap,
  resolveEffectivePermissions,
  hasEffectivePermission,
  isMembershipActiveForAccess,
  normalizeUserRole,
  VALID_USER_ROLES,
} from '../utils/rbac';
import {
  buildPhoneLookupId,
  buildUidLookupId,
  normalizeEmailAddress,
  normalizePhoneE164Loose,
} from '../utils/accountLookup';

export type LoadingStage = 'connecting' | 'authenticating' | 'fetching_data' | 'syncing_inventory' | 'ready';

function getActiveRestaurantStorageKey(uid: string): string {
  return `stoqo_active_restaurant_v1_${uid}`;
}

function readStoredRestaurantId(uid: string): string | null {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return null;
  try {
    return window.localStorage.getItem(getActiveRestaurantStorageKey(uid));
  } catch {
    return null;
  }
}

function writeStoredRestaurantId(uid: string, restaurantId: string | null): void {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return;
  try {
    if (restaurantId) {
      window.localStorage.setItem(getActiveRestaurantStorageKey(uid), restaurantId);
    } else {
      window.localStorage.removeItem(getActiveRestaurantStorageKey(uid));
    }
  } catch {
    // ignore storage quota errors
  }
}

interface AuthContextType {
  user: FirebaseUser | null;
  userProfile: UserProfile | null;
  activeRestaurant: Restaurant | null;
  activeRestaurantId: string | null;
  activeRole: UserRole | null;
  activeDepartmentId: string | null;
  activeDepartmentName: string | null;
  activePermissions: RolePermissionsMap;
  hasPermission: (permission: PermissionKey) => boolean;
  roleLoading: boolean;
  accessSuspendedNotice: string | null;
  userRestaurants: Restaurant[];
  loading: boolean;
  loadingStage: LoadingStage;
  loadingProgress: number;
  error: string | null;
  clearError: () => void;
  isFirebaseOffline: boolean;
  retryInitialization: () => Promise<void>;
  loginWithGoogle: () => Promise<void>;
  setUpPhoneRecaptcha: (containerId: string) => RecaptchaVerifier;
  sendPhoneOtp: (phoneNumber: string, appVerifier: RecaptchaVerifier) => Promise<ConfirmationResult>;
  logout: () => Promise<void>;
  deleteAccount: () => Promise<void>;
  switchRestaurant: (restaurantId: string) => Promise<void>;
  refreshRestaurants: () => Promise<void>;
  hasRole: (allowedRoles: UserRole[]) => boolean;
  updateOwnProfileName: (newName: string) => Promise<{ success: boolean; normalizedName?: string; error?: string }>;
  subscription: Subscription | null;
  subscriptionLoading: boolean;
  entitlement: SubscriptionEntitlement;
  serverClockOffsetMs: number;
  refreshServerClock: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const EMPTY_PERMISSIONS: RolePermissionsMap = resolveEffectivePermissions(null, null);

function isRestaurantDeleted(restaurant?: Restaurant | null): boolean {
  if (!restaurant) return false;
  return (
    restaurant.isDeleted === true ||
    String(restaurant.accountStatus || '').toUpperCase() === 'DELETED'
  );
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<FirebaseUser | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [activeRestaurant, setActiveRestaurant] = useState<Restaurant | null>(null);
  const [activeRestaurantId, setActiveRestaurantId] = useState<string | null>(null);
  const [activeRole, setActiveRole] = useState<UserRole | null>(null);
  const [activeDepartmentId, setActiveDepartmentId] = useState<string | null>(null);
  const [activeDepartmentName, setActiveDepartmentName] = useState<string | null>(null);
  const [activePermissions, setActivePermissions] = useState<RolePermissionsMap>(EMPTY_PERMISSIONS);
  const [roleLoading, setRoleLoading] = useState<boolean>(false);
  const [accessSuspendedNotice, setAccessSuspendedNotice] = useState<string | null>(null);
  const [userRestaurants, setUserRestaurants] = useState<Restaurant[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingStage, setLoadingStage] = useState<LoadingStage>('connecting');
  const [loadingProgress, setLoadingProgress] = useState<number>(25);
  const [error, setError] = useState<string | null>(null);
  const [isFirebaseOffline, setIsFirebaseOffline] = useState<boolean>(false);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [subscriptionLoading, setSubscriptionLoading] = useState<boolean>(false);
  const [serverClockOffsetMs, setServerClockOffsetMs] = useState<number>(0);
  const [nowTickMs, setNowTickMs] = useState<number>(() => Date.now());
  const reconciledAuditRef = useRef<Set<string>>(new Set());

  // Sync authoritative server clock to prevent client clock drift/tampering on countdown
  const refreshServerClock = async () => {
    try {
      const res = await fetch('/api/subscription/status', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (typeof data?.serverTimeMs === 'number' && Number.isFinite(data.serverTimeMs)) {
        const localNow = Date.now();
        setServerClockOffsetMs(data.serverTimeMs - localNow);
        setNowTickMs(localNow);
      }
    } catch {
      // Non-fatal: falls back to local clock until server responds
    }
  };

  useEffect(() => {
    refreshServerClock();
    // Recalculate countdown every 60s while app is open
    const intervalId = window.setInterval(() => {
      setNowTickMs(Date.now());
    }, 60 * 1000);

    // Recalculate immediately when returning to the app or refocusing the tab
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        setNowTickMs(Date.now());
        refreshServerClock();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
  }, []);

  // Real-time subscription document listener for the active restaurant
  useEffect(() => {
    if (!user || !activeRestaurantId) {
      setSubscription(null);
      setSubscriptionLoading(false);
      return;
    }

    setSubscriptionLoading(true);
    setNowTickMs(Date.now());
    refreshServerClock();

    const subRef = doc(db, 'restaurants', activeRestaurantId, 'subscriptions', 'current');
    const unsubscribe = onSnapshot(
      subRef,
      (snap) => {
        if (snap.exists()) {
          setSubscription(snap.data() as Subscription);
        } else {
          setSubscription(null);
        }
        setSubscriptionLoading(false);
      },
      (err) => {
        console.warn('Subscription entitlement listener warning:', err);
        setSubscriptionLoading(false);
      }
    );

    return () => unsubscribe();
  }, [user, activeRestaurantId]);

  // Real-time watcher on the active restaurant document so old sessions are immediately
  // locked out if a Super Admin deletes/deactivates the restaurant.
  useEffect(() => {
    if (!user || !activeRestaurantId) return;

    const restRef = doc(db, 'restaurants', activeRestaurantId);
    const unsubscribe = onSnapshot(
      restRef,
      (snap) => {
        const data = snap.exists() ? ({ ...(snap.data() as Restaurant), id: snap.id } as Restaurant) : null;
        if (!data || isRestaurantDeleted(data)) {
          const remaining = userRestaurants.filter(
            (r) => r.id !== activeRestaurantId && !isRestaurantDeleted(r)
          );
          setUserRestaurants(remaining);
          if (remaining.length > 0) {
            const nextRest = remaining[0];
            setActiveRestaurant(nextRest);
            setActiveRestaurantId(nextRest.id);
            writeStoredRestaurantId(user.uid, nextRest.id);
            resolveUserRole(user.uid, nextRest).catch(() => {});
          } else {
            setActiveRestaurant(null);
            setActiveRestaurantId(null);
            setActiveRole(null);
            setActiveDepartmentId(null);
            setActiveDepartmentName(null);
            setActivePermissions(EMPTY_PERMISSIONS);
            writeStoredRestaurantId(user.uid, null);
            setAccessSuspendedNotice(
              'This restaurant account has been deleted and deactivated. Access is no longer available.'
            );
          }
        }
      },
      (err: any) => {
        // Permission denied when Firestore rules immediately revoke access on deleted restaurant
        if (err?.code === 'permission-denied') {
          const remaining = userRestaurants.filter(
            (r) => r.id !== activeRestaurantId && !isRestaurantDeleted(r)
          );
          setUserRestaurants(remaining);
          if (remaining.length > 0) {
            const nextRest = remaining[0];
            setActiveRestaurant(nextRest);
            setActiveRestaurantId(nextRest.id);
            writeStoredRestaurantId(user.uid, nextRest.id);
            resolveUserRole(user.uid, nextRest).catch(() => {});
          } else {
            setActiveRestaurant(null);
            setActiveRestaurantId(null);
            setActiveRole(null);
            setActiveDepartmentId(null);
            setActiveDepartmentName(null);
            setActivePermissions(EMPTY_PERMISSIONS);
            writeStoredRestaurantId(user.uid, null);
            setAccessSuspendedNotice(
              'Your access to this restaurant has been revoked because the account was deactivated or your membership was suspended.'
            );
          }
        }
      }
    );

    return () => unsubscribe();
  }, [user, activeRestaurantId, userRestaurants]);

  const entitlement = useMemo(
    () =>
      evaluateSubscriptionEntitlement(
        activeRestaurant,
        subscription,
        nowTickMs + serverClockOffsetMs
      ),
    [activeRestaurant, subscription, nowTickMs, serverClockOffsetMs]
  );

  // Safe non-extending audit reconciliation for existing accounts with >14d erroneous trial expiry
  // Never resets trial start date, never extends expired trials, never touches active paid subscriptions
  useEffect(() => {
    if (
      !user ||
      !activeRestaurantId ||
      !subscription ||
      subscriptionLoading ||
      entitlement.isPaidActive ||
      !entitlement.needsAuditCorrection ||
      !entitlement.trialEndDate
    ) {
      return;
    }

    const isOwner = activeRole === 'OWNER' || activeRestaurant?.ownerUid === user.uid;
    if (!isOwner) return;

    const reconcileKey = `${activeRestaurantId}:${entitlement.trialEndDate}`;
    if (reconciledAuditRef.current.has(reconcileKey)) return;
    reconciledAuditRef.current.add(reconcileKey);

    const subRef = doc(db, 'restaurants', activeRestaurantId, 'subscriptions', 'current');
    const updatePayload: Record<string, any> = {
      trialEndDate: entitlement.trialEndDate,
      currentPeriodEnd: entitlement.trialEndDate,
      auditFlag: entitlement.auditFlagReason || 'TRIAL_CORRECTED_TO_14_DAYS',
      updatedAt: new Date(nowTickMs + serverClockOffsetMs).toISOString(),
    };
    if (!subscription.trialStartDate && entitlement.trialStartDate) {
      updatePayload.trialStartDate = entitlement.trialStartDate;
    }
    if (entitlement.isTrialExpired) {
      updatePayload.status = 'EXPIRED';
    }

    updateDoc(subRef, updatePayload).catch((err) => {
      console.warn('Non-fatal trial audit reconciliation skipped:', err);
    });
  }, [
    user,
    activeRestaurantId,
    activeRestaurant?.ownerUid,
    activeRole,
    subscription,
    subscriptionLoading,
    entitlement,
    nowTickMs,
    serverClockOffsetMs,
  ]);

  // Sync any verified server-side Razorpay webhook subscription updates into Firestore (Owner session)
  useEffect(() => {
    if (!user || !activeRestaurantId || subscriptionLoading) return;
    const isOwner = activeRole === 'OWNER' || activeRestaurant?.ownerUid === user.uid;
    if (!isOwner) return;

    let cancelled = false;

    const syncVerifiedWebhookUpdate = async () => {
      try {
        const idToken = await user.getIdToken();
        const res = await fetch(
          `/api/subscription/entitlement?restaurantId=${encodeURIComponent(activeRestaurantId)}`,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${idToken}` },
            cache: 'no-store',
          }
        );
        if (!res.ok || cancelled) return;
        const data = await res.json();
        const pending = data?.verifiedWebhookSync;
        if (!pending || !pending.eventId || cancelled) return;

        const syncKey = `wh:${activeRestaurantId}:${pending.eventId}`;
        if (reconciledAuditRef.current.has(syncKey)) return;
        reconciledAuditRef.current.add(syncKey);

        const subRef = doc(db, 'restaurants', activeRestaurantId, 'subscriptions', 'current');
        const existingIds = Array.isArray(subscription?.processedPaymentIds)
          ? subscription.processedPaymentIds
          : [];

        const effectiveStatus =
          pending.status === 'TRIAL' && subscription?.status ? subscription.status : pending.status;

        const existingHistory = Array.isArray(subscription?.paymentHistory)
          ? subscription.paymentHistory
          : [];
        const entry = pending.paymentHistoryEntry;
        const mergedHistory =
          entry && entry.paymentId && !existingHistory.some((h: any) => h?.paymentId === entry.paymentId && h?.status === entry.status)
            ? [entry, ...existingHistory].slice(0, 100)
            : existingHistory;

        const payload: Record<string, any> = {
          id: 'current',
          restaurantId: activeRestaurantId,
          planId: pending.planId,
          planName: pending.planName,
          status: effectiveStatus,
          amount: pending.amount,
          amountInPaise: pending.amountInPaise,
          currency: pending.currency,
          billingCycle: pending.billingCycle,
          validityDays: pending.validityDays || 30,
          ...(typeof pending.gracePeriodDays === 'number'
            ? { gracePeriodDays: pending.gracePeriodDays }
            : {}),
          ...(pending.gracePeriodEndsAt !== undefined
            ? { gracePeriodEndsAt: pending.gracePeriodEndsAt }
            : {}),
          ...(pending.renewalFailedAt !== undefined
            ? { renewalFailedAt: pending.renewalFailedAt }
            : {}),
          ...(mergedHistory.length > 0 ? { paymentHistory: mergedHistory } : {}),
          updatedAt: pending.updatedAt,
          ...(pending.razorpayPlanId ? { razorpayPlanId: pending.razorpayPlanId } : {}),
          ...(pending.razorpayPaymentId
            ? {
                razorpayPaymentId: pending.razorpayPaymentId,
                processedPaymentIds: Array.from(
                  new Set([...existingIds, pending.razorpayPaymentId])
                ),
              }
            : {}),
          ...(pending.razorpayOrderId ? { razorpayOrderId: pending.razorpayOrderId } : {}),
          ...(pending.razorpaySubscriptionId
            ? {
                razorpaySubscriptionId: pending.razorpaySubscriptionId,
                pendingRazorpaySubscriptionId: null,
              }
            : {}),
          ...(pending.razorpaySubscriptionStatus
            ? { razorpaySubscriptionStatus: pending.razorpaySubscriptionStatus }
            : {}),
          ...(typeof pending.autoPayAuthorized === 'boolean'
            ? { autoPayAuthorized: pending.autoPayAuthorized }
            : {}),
          ...(pending.nextChargeAt !== undefined ? { nextChargeAt: pending.nextChargeAt } : {}),
          ...(typeof pending.paidCount === 'number' ? { paidCount: pending.paidCount } : {}),
          ...(pending.currentPeriodStart
            ? { currentPeriodStart: pending.currentPeriodStart }
            : {}),
          ...(pending.currentPeriodEnd ? { currentPeriodEnd: pending.currentPeriodEnd } : {}),
          ...(typeof pending.cancelAtPeriodEnd === 'boolean'
            ? { cancelAtPeriodEnd: pending.cancelAtPeriodEnd }
            : {}),
          ...(pending.lastVerifiedPaymentAt
            ? { lastVerifiedPaymentAt: pending.lastVerifiedPaymentAt }
            : {}),
          ...(pending.lastError !== undefined ? { lastError: pending.lastError } : {}),
        };

        await setDoc(subRef, payload, { merge: true });

        if (pending.status === 'ACTIVE' && pending.currentPeriodEnd) {
          await updateDoc(doc(db, 'restaurants', activeRestaurantId), {
            'subscription.plan': pending.planName,
            'subscription.planId': pending.planId,
            'subscription.status': 'ACTIVE',
            'subscription.amount': pending.amount,
            'subscription.amountInPaise': pending.amountInPaise,
            'subscription.currency': pending.currency,
            'subscription.billingCycle': pending.billingCycle,
            'subscription.currentPeriodEnd': pending.currentPeriodEnd,
          });
        }
      } catch {
        // Non-fatal webhook reconciliation skip
      }
    };

    syncVerifiedWebhookUpdate();
    return () => {
      cancelled = true;
    };
  }, [user, activeRestaurantId, activeRestaurant?.ownerUid, activeRole, subscriptionLoading]);

  // 1. Initial connection verification
  useEffect(() => {
    validateFirebaseConnection().then((res) => {
      if (!res.ok) {
        setIsFirebaseOffline(true);
        setError(res.message || 'Firebase is offline');
        setLoading(false);
      } else {
        setLoadingStage('authenticating');
        setLoadingProgress(50);
      }
    });
  }, []);

  const syncSignedInUserProfileAndAuthorizations = async (currentUser: FirebaseUser) => {
    const userDocRef = doc(db, 'users', currentUser.uid);
    const userSnap = await getDoc(userDocRef);
    const now = new Date().toISOString();
    const normEmail = normalizeEmailAddress(currentUser.email);
    const phoneCheck = currentUser.phoneNumber
      ? normalizePhoneE164Loose(currentUser.phoneNumber)
      : null;
    const normPhone = phoneCheck?.valid ? phoneCheck.e164 : currentUser.phoneNumber || '';

    let profileData: UserProfile;

    if (userSnap.exists()) {
      profileData = userSnap.data() as UserProfile;
      const profileUpdates: Record<string, any> = { lastLoginAt: now };
      if (normEmail && !profileData.email) {
        profileUpdates.email = normEmail;
        profileData = { ...profileData, email: normEmail };
      }
      if (normPhone && !profileData.phone) {
        profileUpdates.phone = normPhone;
        profileData = { ...profileData, phone: normPhone };
      }
      await setDoc(userDocRef, profileUpdates, { merge: true });
    } else {
      profileData = {
        uid: currentUser.uid,
        name: currentUser.displayName || (normEmail ? normEmail.split('@')[0] : 'Staff User'),
        email: normEmail,
        phone: normPhone,
        photoURL: currentUser.photoURL || '',
        createdAt: now,
        lastLoginAt: now,
        accountStatus: 'active',
        restaurantIds: [],
      };
      await setDoc(userDocRef, profileData);
    }

    setUserProfile(profileData);

    // Always run authorization sync for BOTH Google (email) AND Phone OTP (phone) AND UID-linked accounts
    let effectiveRestaurantIds = Array.isArray(profileData.restaurantIds)
      ? [...profileData.restaurantIds]
      : [];
    let suspendedRestaurantIds: string[] = [];

    try {
      const syncResult = await syncUserAuthorizations({
        uid: currentUser.uid,
        email: currentUser.email,
        phone: currentUser.phoneNumber,
        displayName: currentUser.displayName || profileData.name,
      });
      if (syncResult.activatedRestaurantIds.length > 0) {
        effectiveRestaurantIds = Array.from(
          new Set([...effectiveRestaurantIds, ...syncResult.activatedRestaurantIds])
        );
        setUserProfile((prev) => (prev ? { ...prev, restaurantIds: effectiveRestaurantIds } : prev));
      }
      suspendedRestaurantIds = syncResult.suspendedRestaurantIds;
    } catch (syncErr) {
      console.error('Error during authorization sync:', syncErr);
    }

    return {
      profileData,
      effectiveRestaurantIds,
      suspendedRestaurantIds,
      normEmail,
      normPhone,
    };
  };

  // 2. Auth state observer
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      setUser(currentUser);
      if (!currentUser) {
        setUserProfile(null);
        setActiveRestaurant(null);
        setActiveRestaurantId(null);
        setActiveRole(null);
        setActiveDepartmentId(null);
        setActiveDepartmentName(null);
        setActivePermissions(EMPTY_PERMISSIONS);
        setAccessSuspendedNotice(null);
        setUserRestaurants([]);
        setLoadingStage('ready');
        setLoadingProgress(100);
        setLoading(false);
        return;
      }

      try {
        setLoadingStage('fetching_data');
        setLoadingProgress(70);

        const { profileData, effectiveRestaurantIds, suspendedRestaurantIds } =
          await syncSignedInUserProfileAndAuthorizations(currentUser);

        setLoadingStage('syncing_inventory');
        setLoadingProgress(90);
        await loadUserRestaurants(
          currentUser.uid,
          effectiveRestaurantIds,
          profileData,
          suspendedRestaurantIds
        );

        setLoadingStage('ready');
        setLoadingProgress(100);
      } catch (err) {
        console.error('Error fetching user profile:', err);
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    });

    return () => unsubscribe();
  }, []);

  // Retry initialization on user action
  const retryInitialization = async () => {
    setError(null);
    setIsFirebaseOffline(false);
    setLoading(true);
    setLoadingStage('connecting');
    setLoadingProgress(25);

    try {
      const connRes = await validateFirebaseConnection();
      if (!connRes.ok) {
        setIsFirebaseOffline(true);
        setError(connRes.message || 'Firebase is offline');
        setLoading(false);
        return;
      }

      setLoadingStage('authenticating');
      setLoadingProgress(50);

      const currentUser = auth.currentUser;
      if (!currentUser) {
        setLoadingStage('ready');
        setLoadingProgress(100);
        setLoading(false);
        return;
      }

      setLoadingStage('fetching_data');
      setLoadingProgress(70);

      const { profileData, effectiveRestaurantIds, suspendedRestaurantIds } =
        await syncSignedInUserProfileAndAuthorizations(currentUser);

      setLoadingStage('syncing_inventory');
      setLoadingProgress(90);
      await loadUserRestaurants(
        currentUser.uid,
        effectiveRestaurantIds,
        profileData,
        suspendedRestaurantIds
      );

      setLoadingStage('ready');
      setLoadingProgress(100);
      setLoading(false);
    } catch (err) {
      console.error('Retry initialization failed:', err);
      setError(err instanceof Error ? err.message : 'Failed to connect to Firebase database');
      setLoading(false);
    }
  };

  // Resolve user role, department scope, and custom permissions for a restaurant
  const resolveUserRole = async (
    uid: string,
    restaurant: Restaurant,
    currentProfile?: UserProfile
  ): Promise<{
    allowed: boolean;
    role: UserRole | null;
    departmentId: string | null;
    departmentName: string | null;
    permissions: RolePermissionsMap;
  }> => {
    const syncMemberDisplayNameIfNewer = async (memberName?: string, memberNameUpdatedAt?: string) => {
      if (!memberName || !memberNameUpdatedAt) return;
      const knownProfile = currentProfile || userProfile;
      const rootUpdatedAt = knownProfile?.nameUpdatedAt || '';
      if (!rootUpdatedAt || memberNameUpdatedAt > rootUpdatedAt) {
        if (knownProfile?.name !== memberName) {
          try {
            if (auth.currentUser) {
              await updateProfile(auth.currentUser, { displayName: memberName });
            }
            await updateDoc(doc(db, 'users', uid), {
              name: memberName,
              nameUpdatedAt: memberNameUpdatedAt,
            });
            setUserProfile((prev) =>
              prev ? { ...prev, name: memberName, nameUpdatedAt: memberNameUpdatedAt } : prev
            );
          } catch (syncNameErr) {
            console.error('Failed to reconcile updated member display name:', syncNameErr);
          }
        }
      }
    };

    if (isRestaurantDeleted(restaurant)) {
      setActiveRole(null);
      setActiveDepartmentId(null);
      setActiveDepartmentName(null);
      setActivePermissions(EMPTY_PERMISSIONS);
      return {
        allowed: false,
        role: null,
        departmentId: null,
        departmentName: null,
        permissions: EMPTY_PERMISSIONS,
      };
    }

    if (restaurant.ownerUid === uid) {
      const ownerPerms = resolveEffectivePermissions('OWNER');
      setActiveRole('OWNER');
      setActiveDepartmentId(null);
      setActiveDepartmentName(null);
      setActivePermissions(ownerPerms);
      try {
        const ownerMemberDoc = await getDoc(doc(db, 'restaurants', restaurant.id, 'users', uid));
        if (ownerMemberDoc.exists()) {
          const uData = ownerMemberDoc.data() as RestaurantUser;
          await syncMemberDisplayNameIfNewer(uData.name, uData.nameUpdatedAt);
          await updateDoc(ownerMemberDoc.ref, { lastLoginAt: new Date().toISOString() }).catch(() => {});
        }
      } catch {
        // Ignore non-fatal sync error for owner
      }
      return {
        allowed: true,
        role: 'OWNER',
        departmentId: null,
        departmentName: null,
        permissions: ownerPerms,
      };
    }

    try {
      const userMemberRef = doc(db, 'restaurants', restaurant.id, 'users', uid);
      const userMemberDoc = await getDoc(userMemberRef);
      if (userMemberDoc.exists()) {
        const uData = userMemberDoc.data() as RestaurantUser;
        const memberRestId = String(uData.restaurantId || '').trim();
        if (
          !isMembershipActiveForAccess(uData) ||
          (memberRestId && memberRestId !== restaurant.id)
        ) {
          setActiveRole(null);
          setActiveDepartmentId(null);
          setActiveDepartmentName(null);
          setActivePermissions(EMPTY_PERMISSIONS);
          return {
            allowed: false,
            role: null,
            departmentId: null,
            departmentName: null,
            permissions: EMPTY_PERMISSIONS,
          };
        }

        const role = normalizeUserRole(uData.role) || 'DEPARTMENT_STAFF';
        const perms = resolveEffectivePermissions(role, uData.permissions);
        const deptId = uData.departmentId || null;
        const deptName = uData.departmentName || null;

        setActiveRole(role);
        setActiveDepartmentId(deptId);
        setActiveDepartmentName(deptName);
        setActivePermissions(perms);

        await syncMemberDisplayNameIfNewer(uData.name, uData.nameUpdatedAt);
        updateDoc(userMemberRef, { lastLoginAt: new Date().toISOString() }).catch(() => {});

        return {
          allowed: true,
          role,
          departmentId: deptId,
          departmentName: deptName,
          permissions: perms,
        };
      }

      // Fallback check in authorizations subcollection (by attachedUid, targetUid, email, or phone)
      const currentUser = auth.currentUser;
      const candidateQueries = [
        query(collection(db, 'restaurants', restaurant.id, 'authorizations'), where('attachedUid', '==', uid)),
        query(collection(db, 'restaurants', restaurant.id, 'authorizations'), where('targetUid', '==', uid)),
      ];
      if (currentUser?.email) {
        candidateQueries.push(
          query(
            collection(db, 'restaurants', restaurant.id, 'authorizations'),
            where('email', '==', normalizeEmailAddress(currentUser.email))
          )
        );
      }
      if (currentUser?.phoneNumber) {
        const phoneNorm = normalizePhoneE164Loose(currentUser.phoneNumber);
        if (phoneNorm.valid) {
          candidateQueries.push(
            query(
              collection(db, 'restaurants', restaurant.id, 'authorizations'),
              where('phone', '==', phoneNorm.e164)
            )
          );
        }
      }

      for (const qRef of candidateQueries) {
        try {
          const authSnap = await getDocs(qRef);
          if (!authSnap.empty) {
            const authDoc = authSnap.docs[0];
            const authData = authDoc.data() as StaffAuthorization;
            if (!isMembershipActiveForAccess(authData)) {
              return {
                allowed: false,
                role: null,
                departmentId: null,
                departmentName: null,
                permissions: EMPTY_PERMISSIONS,
              };
            }
            const role = normalizeUserRole(authData.role) || 'DEPARTMENT_STAFF';
            const perms = resolveEffectivePermissions(role, authData.permissions);
            const deptId = authData.departmentId || null;
            const deptName = authData.departmentName || null;

            // Self-heal missing membership doc strictly matching the active authorization record
            // so Firestore security rules recognize this authorized member on transactional writes.
            try {
              const linkPayload: Record<string, unknown> = {
                uid,
                restaurantId: restaurant.id,
                authorizationId: authDoc.id,
                role: String(authData.role || role).trim().toUpperCase(),
                status: 'ACTIVE',
                accountStatus: 'ACTIVE',
                name: authData.fullName || currentUser?.displayName || currentUser?.email || 'Team Member',
                lastLoginAt: new Date().toISOString(),
                createdAt: authData.authorizedAt || new Date().toISOString(),
              };
              if (authData.email) linkPayload.email = authData.email;
              if (authData.phone) linkPayload.phone = authData.phone;
              if (
                authData.permissions &&
                typeof authData.permissions === 'object' &&
                Object.keys(authData.permissions).length > 0
              ) {
                linkPayload.permissions = authData.permissions;
              }
              if (authData.departmentId) {
                linkPayload.departmentId = authData.departmentId;
              }
              if (authData.departmentName) {
                linkPayload.departmentName = authData.departmentName;
              }
              await setDoc(userMemberRef, linkPayload);
            } catch (linkErr) {
              console.warn('[Auth] Failed to self-heal restaurant membership link:', {
                restaurantId: restaurant.id,
                uid,
                authorizationId: authDoc.id,
                error: linkErr instanceof Error ? linkErr.message : String(linkErr),
              });
            }

            setActiveRole(role);
            setActiveDepartmentId(deptId);
            setActiveDepartmentName(deptName);
            setActivePermissions(perms);

            await syncMemberDisplayNameIfNewer(authData.fullName, authData.nameUpdatedAt);
            return {
              allowed: true,
              role,
              departmentId: deptId,
              departmentName: deptName,
              permissions: perms,
            };
          }
        } catch {
          // continue checking fallback queries
        }
      }

      setActiveRole(null);
      setActiveDepartmentId(null);
      setActiveDepartmentName(null);
      setActivePermissions(EMPTY_PERMISSIONS);
      return {
        allowed: false,
        role: null,
        departmentId: null,
        departmentName: null,
        permissions: EMPTY_PERMISSIONS,
      };
    } catch (e) {
      console.error('Error resolving role:', e);
      setActiveRole(null);
      setActiveDepartmentId(null);
      setActiveDepartmentName(null);
      setActivePermissions(EMPTY_PERMISSIONS);
      return {
        allowed: false,
        role: null,
        departmentId: null,
        departmentName: null,
        permissions: EMPTY_PERMISSIONS,
      };
    }
  };

  // Fetch restaurants where user is owner or ACTIVE member
  const loadUserRestaurants = async (
    uid: string,
    assignedRestaurantIds: string[],
    currentProfile?: UserProfile,
    suspendedIdsFromSync: string[] = []
  ) => {
    try {
      const suspendedSet = new Set<string>(suspendedIdsFromSync);

      // 1. Query restaurants owned by user (exclude deleted/deactivated accounts)
      let deletedOwnedCount = 0;
      const ownedList: Restaurant[] = [];
      try {
        const ownedQuery = query(collection(db, 'restaurants'), where('ownerUid', '==', uid));
        const ownedSnap = await getDocs(ownedQuery);
        ownedSnap.docs.forEach((d) => {
          const r = { ...(d.data() as Restaurant), id: d.id };
          if (isRestaurantDeleted(r)) {
            deletedOwnedCount += 1;
            suspendedSet.add(r.id);
          } else {
            ownedList.push(r);
          }
        });
      } catch (ownedErr) {
        console.warn('Non-fatal owned restaurants query warning:', ownedErr);
      }

      // 2. Discover candidate restaurant IDs from assigned list, /accountLinks, and collectionGroup('users')
      const candidateIds = new Set<string>(assignedRestaurantIds);

      try {
        const uidLinksSnap = await getDocs(
          collection(db, 'accountLinks', buildUidLookupId(uid), 'restaurants')
        );
        uidLinksSnap.docs.forEach((d) => {
          const data = d.data();
          if (data?.restaurantId) {
            if (data.status === 'SUSPENDED' || data.accountStatus === 'SUSPENDED') {
              suspendedSet.add(data.restaurantId);
            } else {
              candidateIds.add(data.restaurantId);
            }
          }
        });
      } catch {
        // Non-fatal fallback
      }

      try {
        const directMembershipsSnap = await getDocs(
          query(collectionGroup(db, 'users'), where('uid', '==', uid))
        );
        directMembershipsSnap.docs.forEach((d) => {
          const m = d.data() as RestaurantUser;
          if (m?.restaurantId) {
            if (!isMembershipActiveForAccess(m)) {
              suspendedSet.add(m.restaurantId);
            } else {
              candidateIds.add(m.restaurantId);
            }
          }
        });
      } catch {
        // Collection group fallback optional
      }

      // Also check legacy email authorizations collectionGroup if email is verified
      const currentUser = auth.currentUser;
      if (currentUser?.email) {
        try {
          const authGroupQuery = query(
            collectionGroup(db, 'authorizations'),
            where('email', '==', normalizeEmailAddress(currentUser.email))
          );
          const authGroupSnap = await getDocs(authGroupQuery);
          authGroupSnap.docs.forEach((d) => {
            const authData = d.data() as StaffAuthorization;
            if (authData.restaurantId) {
              if (authData.status === 'SUSPENDED' || authData.accountStatus === 'SUSPENDED') {
                suspendedSet.add(authData.restaurantId);
              } else {
                candidateIds.add(authData.restaurantId);
              }
            }
          });
        } catch {
          // Non-fatal fallback
        }
      }

      // Also discover restaurants authorized via verified Firebase Phone Number (index-free accountLinks + fallback)
      if (currentUser?.phoneNumber) {
        const phoneNorm = normalizePhoneE164Loose(currentUser.phoneNumber);
        const e164Phone = phoneNorm.valid ? phoneNorm.e164 : currentUser.phoneNumber.trim();
        if (e164Phone) {
          try {
            const phoneLookupId = await buildPhoneLookupId(e164Phone);
            const phoneLinksSnap = await getDocs(
              query(
                collection(db, 'accountLinks', phoneLookupId, 'restaurants'),
                where('phone', '==', e164Phone)
              )
            );
            phoneLinksSnap.docs.forEach((d) => {
              const data = d.data();
              if (data?.restaurantId) {
                if (data.status === 'SUSPENDED' || data.accountStatus === 'SUSPENDED') {
                  suspendedSet.add(data.restaurantId);
                } else {
                  candidateIds.add(data.restaurantId);
                }
              }
            });
          } catch {
            // Non-fatal fallback
          }

          try {
            const phoneAuthSnap = await getDocs(
              query(collectionGroup(db, 'authorizations'), where('phone', '==', e164Phone))
            );
            phoneAuthSnap.docs.forEach((d) => {
              const authData = d.data() as StaffAuthorization;
              if (authData.restaurantId) {
                if (!isMembershipActiveForAccess(authData)) {
                  suspendedSet.add(authData.restaurantId);
                } else {
                  candidateIds.add(authData.restaurantId);
                }
              }
            });
          } catch {
            // Non-fatal fallback
          }
        }
      }

      // 3. Load each candidate restaurant safely (never let one revoked restaurant abort login!)
      const memberList: Restaurant[] = [];
      const checkedIds = new Set<string>(ownedList.map((r) => r.id));

      for (const rId of candidateIds) {
        if (!rId || checkedIds.has(rId)) continue;
        checkedIds.add(rId);

        if (suspendedSet.has(rId)) {
          continue;
        }

        try {
          // Verify membership status first when not owner
          let isActiveMember = true;
          try {
            const memberDoc = await getDoc(doc(db, 'restaurants', rId, 'users', uid));
            if (memberDoc.exists()) {
              const memberData = memberDoc.data() as RestaurantUser;
              if (!isMembershipActiveForAccess(memberData)) {
                isActiveMember = false;
                suspendedSet.add(rId);
              }
            }
          } catch {
            // May rely on authorization doc fallback below
          }

          if (!isActiveMember) continue;

          const rDoc = await getDoc(doc(db, 'restaurants', rId));
          if (rDoc.exists()) {
            const restData = { ...(rDoc.data() as Restaurant), id: rDoc.id };
            if (!isRestaurantDeleted(restData)) {
              memberList.push(restData);
            } else {
              suspendedSet.add(rId);
            }
          }
        } catch (restErr) {
          console.warn(`Skipping inaccessible or revoked restaurant ${rId}:`, restErr);
        }
      }

      const all = [...ownedList, ...memberList];
      setUserRestaurants(all);

      // Update accountDirectory so other owners can reliably detect existing STOQO accounts without exposing restaurant data
      if (auth.currentUser) {
        upsertAccountDirectoryEntries({
          uid,
          displayName: currentProfile?.name || auth.currentUser.displayName || 'User',
          email: currentUser?.email || currentProfile?.email || null,
          phone: currentUser?.phoneNumber || currentProfile?.phone || null,
          restaurantCount: all.length,
        }).catch(() => {});
      }

      if (all.length > 0) {
        setAccessSuspendedNotice(null);
        const savedRestId = readStoredRestaurantId(uid);
        const preferredRest =
          (savedRestId ? all.find((r) => r.id === savedRestId) : undefined) || all[0];

        setRoleLoading(true);
        let selectedRest: Restaurant | null = null;
        const orderedCandidates = [
          preferredRest,
          ...all.filter((r) => r.id !== preferredRest.id),
        ];

        for (const candidate of orderedCandidates) {
          const resolved = await resolveUserRole(uid, candidate, currentProfile);
          if (resolved.allowed) {
            selectedRest = candidate;
            break;
          }
        }

        if (selectedRest) {
          setActiveRestaurant(selectedRest);
          setActiveRestaurantId(selectedRest.id);
          writeStoredRestaurantId(uid, selectedRest.id);
        } else {
          setActiveRestaurant(null);
          setActiveRestaurantId(null);
          writeStoredRestaurantId(uid, null);
          setAccessSuspendedNotice(
            'Your restaurant access has been suspended or revoked. Contact the restaurant Owner.'
          );
        }
        setRoleLoading(false);
      } else {
        setActiveRestaurant(null);
        setActiveRestaurantId(null);
        setActiveRole(null);
        setActiveDepartmentId(null);
        setActiveDepartmentName(null);
        setActivePermissions(EMPTY_PERMISSIONS);
        writeStoredRestaurantId(uid, null);
        if (deletedOwnedCount > 0 && suspendedSet.size === deletedOwnedCount) {
          setAccessSuspendedNotice(
            'This restaurant account has been deleted and deactivated. Please contact STOQO support if you believe this is an error.'
          );
        } else if (suspendedSet.size > 0) {
          setAccessSuspendedNotice(
            'Your restaurant membership is currently suspended or the restaurant account has been deactivated.'
          );
        } else {
          setAccessSuspendedNotice(null);
        }
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, 'restaurants');
    }
  };

  const switchRestaurant = async (restaurantId: string) => {
    const found = userRestaurants.find((r) => r.id === restaurantId);
    if (!found || !user) return;
    if (found.id === activeRestaurantId) return;

    setRoleLoading(true);
    try {
      // Clear previous tenant context immediately while resolving role for target restaurant
      const resolved = await resolveUserRole(user.uid, found);
      if (!resolved.allowed) {
        setAccessSuspendedNotice(
          `Your access to "${found.name}" has been suspended or removed.`
        );
        return;
      }
      setAccessSuspendedNotice(null);
      setActiveRestaurant(found);
      setActiveRestaurantId(found.id);
      writeStoredRestaurantId(user.uid, found.id);
    } finally {
      setRoleLoading(false);
    }
  };

  const refreshRestaurants = async () => {
    if (user && userProfile) {
      await loadUserRestaurants(user.uid, userProfile.restaurantIds || [], userProfile);
    }
  };

  const loginWithGoogle = async () => {
    setError(null);
    try {
      const provider = new GoogleAuthProvider();
      await signInWithPopup(auth, provider);
    } catch (err) {
      console.error('Google Sign-In Error:', err);
      setError(err instanceof Error ? err.message : 'Google Sign-In failed');
      throw err;
    }
  };

  const clearError = () => setError(null);

  const setUpPhoneRecaptcha = (containerId: string): RecaptchaVerifier => {
    const win = window as unknown as { stoqoRecaptchaVerifier?: RecaptchaVerifier };
    if (win.stoqoRecaptchaVerifier) {
      try {
        win.stoqoRecaptchaVerifier.clear();
      } catch {
        // Ignore if already cleared
      }
      win.stoqoRecaptchaVerifier = undefined;
    }

    const containerEl = document.getElementById(containerId);
    if (containerEl) {
      containerEl.innerHTML = '';
    }

    const verifier = new RecaptchaVerifier(auth, containerId, {
      size: 'invisible',
      callback: () => {
        // reCAPTCHA solved
      },
    });
    win.stoqoRecaptchaVerifier = verifier;
    return verifier;
  };

  const sendPhoneOtp = async (
    phoneNumber: string,
    appVerifier: RecaptchaVerifier
  ): Promise<ConfirmationResult> => {
    setError(null);
    try {
      return await signInWithPhoneNumber(auth, phoneNumber, appVerifier);
    } catch (err) {
      console.error('Phone Sign-In Error:', err);
      setError(err instanceof Error ? err.message : 'Phone authentication failed');
      throw err;
    }
  };

  const logout = async () => {
    try {
      await signOut(auth);
    } catch (err) {
      console.error('Sign-Out Error:', err);
    }
  };

  const deleteAccount = async () => {
    if (!auth.currentUser) return;
    try {
      const uid = auth.currentUser.uid;
      // Mark suspended in profile
      await setDoc(doc(db, 'users', uid), { accountStatus: 'suspended' }, { merge: true });
      await deleteUser(auth.currentUser);
    } catch (err) {
      console.error('Delete Account Error:', err);
      throw err;
    }
  };

  const hasRole = (allowedRoles: UserRole[]): boolean => {
    if (!activeRole) return false;
    if (activeRole === 'OWNER') return true; // Owner has full access
    return allowedRoles.includes(activeRole);
  };

  const hasPermission = (permission: PermissionKey): boolean => {
    if (!activeRole) return false;
    if (activeRole === 'OWNER') return true;
    return hasEffectivePermission(activeRole, activePermissions, permission);
  };

  const updateOwnProfileName = async (
    newName: string
  ): Promise<{ success: boolean; normalizedName?: string; error?: string }> => {
    const currentUser = auth.currentUser;
    if (!currentUser) {
      return { success: false, error: 'You must be signed in to update your profile name.' };
    }

    const validation = validateDisplayName(newName);
    if (!validation.valid) {
      return { success: false, error: validation.error || 'Please enter a valid display name.' };
    }

    const normalizedName = validation.normalized;
    const previousName = userProfile?.name || currentUser.displayName || 'User';
    if (previousName === normalizedName) {
      return { success: true, normalizedName };
    }

    const now = new Date().toISOString();

    try {
      // 1. Update Firebase Auth display name
      await updateProfile(currentUser, { displayName: normalizedName });

      // 2. Update root /users/{uid} document (only name and nameUpdatedAt)
      const rootUserRef = doc(db, 'users', currentUser.uid);
      try {
        await updateDoc(rootUserRef, {
          name: normalizedName,
          nameUpdatedAt: now,
        });
      } catch (rootErr) {
        handleFirestoreError(rootErr, OperationType.UPDATE, `users/${currentUser.uid}`);
      }

      // 3. Propagate updated display name to all linked restaurant memberships & authorizations
      const restaurantIdsToUpdate = Array.from(
        new Set([
          ...userRestaurants.map((r) => r.id),
          ...(activeRestaurantId ? [activeRestaurantId] : []),
          ...(userProfile?.restaurantIds || []),
        ].filter(Boolean))
      );

      for (const rId of restaurantIdsToUpdate) {
        try {
          const memberRef = doc(db, 'restaurants', rId, 'users', currentUser.uid);
          const memberSnap = await getDoc(memberRef);
          if (memberSnap.exists()) {
            await updateDoc(memberRef, {
              name: normalizedName,
              nameUpdatedAt: now,
            });
          }

          // Also sync linked authorization record if present
          const authByUidQuery = query(
            collection(db, 'restaurants', rId, 'authorizations'),
            where('attachedUid', '==', currentUser.uid),
            limit(1)
          );
          const authByUidSnap = await getDocs(authByUidQuery);
          if (!authByUidSnap.empty) {
            await updateDoc(authByUidSnap.docs[0].ref, {
              fullName: normalizedName,
              nameUpdatedAt: now,
            });
          } else if (currentUser.email) {
            const authByEmailQuery = query(
              collection(db, 'restaurants', rId, 'authorizations'),
              where('email', '==', normalizeEmailAddress(currentUser.email)),
              limit(1)
            );
            const authByEmailSnap = await getDocs(authByEmailQuery);
            if (!authByEmailSnap.empty) {
              await updateDoc(authByEmailSnap.docs[0].ref, {
                fullName: normalizedName,
                nameUpdatedAt: now,
              });
            }
          } else if (currentUser.phoneNumber) {
            const phoneNorm = normalizePhoneE164Loose(currentUser.phoneNumber);
            if (phoneNorm.valid) {
              const authByPhoneQuery = query(
                collection(db, 'restaurants', rId, 'authorizations'),
                where('phone', '==', phoneNorm.e164),
                limit(1)
              );
              const authByPhoneSnap = await getDocs(authByPhoneQuery);
              if (!authByPhoneSnap.empty) {
                await updateDoc(authByPhoneSnap.docs[0].ref, {
                  fullName: normalizedName,
                  nameUpdatedAt: now,
                });
              }
            }
          }
        } catch (tenantErr) {
          console.error(`Failed updating member display name in restaurant ${rId}:`, tenantErr);
        }
      }

      // 4. Write immutable audit log entry on the active restaurant
      if (activeRestaurantId) {
        try {
          const auditRef = doc(collection(db, 'restaurants', activeRestaurantId, 'auditLogs'));
          const auditEntry: AuditLog = {
            id: auditRef.id,
            actorUid: currentUser.uid,
            actorName: normalizedName,
            actorRole: activeRole || 'OWNER',
            action: 'PROFILE_NAME_UPDATED',
            entity: 'UserProfile',
            entityId: currentUser.uid,
            details: `User updated own display name from "${previousName}" to "${normalizedName}"`,
            targetEmail: userProfile?.email || currentUser.email || '',
            targetRole: activeRole || 'OWNER',
            restaurantId: activeRestaurantId,
            createdAt: now,
          };
          await setDoc(auditRef, auditEntry);
        } catch (auditErr) {
          console.error('Non-fatal audit log write failure during self profile update:', auditErr);
        }
      }

      // 5. Update in-memory userProfile state immediately across Header, Profile, and Team views
      setUserProfile((prev) =>
        prev
          ? {
              ...prev,
              name: normalizedName,
              nameUpdatedAt: now,
            }
          : {
              uid: currentUser.uid,
              name: normalizedName,
              nameUpdatedAt: now,
              email: currentUser.email || '',
              phone: currentUser.phoneNumber || '',
              photoURL: currentUser.photoURL || '',
              createdAt: now,
              lastLoginAt: now,
              accountStatus: 'active',
              restaurantIds: restaurantIdsToUpdate,
            }
      );

      return { success: true, normalizedName };
    } catch (err) {
      console.error('[updateOwnProfileName] Failed to update profile name:', err);
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Unable to save display name. Please try again.',
      };
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        userProfile,
        activeRestaurant,
        activeRestaurantId,
        activeRole,
        activeDepartmentId,
        activeDepartmentName,
        activePermissions,
        hasPermission,
        roleLoading,
        accessSuspendedNotice,
        userRestaurants,
        loading,
        loadingStage,
        loadingProgress,
        error,
        clearError,
        isFirebaseOffline,
        retryInitialization,
        loginWithGoogle,
        setUpPhoneRecaptcha,
        sendPhoneOtp,
        logout,
        deleteAccount,
        switchRestaurant,
        refreshRestaurants,
        hasRole,
        updateOwnProfileName,
        subscription,
        subscriptionLoading,
        entitlement,
        serverClockOffsetMs,
        refreshServerClock,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
