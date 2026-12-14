import { auth } from '../firebase/config';
import type {
  AdminCancelSubscriptionResponse,
  AdminDeleteRestaurantResponse,
  AdminDeletionPreviewResponse,
  AdminOverviewResponse,
  AdminPurgeRestaurantResponse,
  AdminRestoreRestaurantResponse,
  ManualPaymentMethod,
  ManualSubscriptionPayment,
} from '../types';

export interface AdminMeResponse {
  isAdmin: boolean;
  uid?: string;
  email?: string;
  configuredViaEnv?: boolean;
}

export interface ActivateManualSubscriptionPayload {
  tenantId: string;
  amount: number;
  paymentMethod: ManualPaymentMethod;
  durationMonths: 1 | 3 | 6 | 12;
  activationDate: string; // YYYY-MM-DD or ISO string
  paymentReference?: string;
  paymentNotes?: string;
  idempotencyKey: string;
}

export interface ActivateManualSubscriptionResult {
  ok: boolean;
  duplicate: boolean;
  message: string;
  paymentRecord: ManualSubscriptionPayment;
  subscription?: Record<string, any>;
}

export interface TenantHistoryResponse {
  tenantId: string;
  restaurantName: string;
  ownerUid: string;
  ownerProfile: Record<string, any> | null;
  subscription: Record<string, any> | null;
  entitlement: Record<string, any>;
  manualPayments: ManualSubscriptionPayment[];
}

export interface AdminCancelSubscriptionPayload {
  tenantId: string;
  cancelMode: 'IMMEDIATE' | 'END_OF_CYCLE';
  confirmCancellation: true;
  reason?: string;
}

export interface AdminDeleteRestaurantPayload {
  tenantId: string;
  confirmRestaurantName: string;
  reason: string;
  acknowledgeActiveSubscriptionWarning: boolean;
  acknowledgeContinuedBillingRisk: boolean;
}

export interface AdminPurgeRestaurantPayload {
  tenantId: string;
  confirmRestaurantName: string;
  confirmPermanentPurge: true;
  reason?: string;
}

export function generateManualActivationIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 32);
  }
  const randomPart = Math.random().toString(36).slice(2, 14);
  return `man_${Date.now().toString(36)}_${randomPart}`;
}

async function getAdminAuthHeaders(forceRefresh = false): Promise<Record<string, string>> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('You must be signed in to access the STOQO Admin Panel.');
  }
  const idToken = await currentUser.getIdToken(forceRefresh);
  return {
    Authorization: `Bearer ${idToken}`,
    'Content-Type': 'application/json',
  };
}

/**
 * Lightweight server-verified check used to determine whether the signed-in user
 * is the authorized STOQO Platform Owner. Returns `{ isAdmin: false }` quietly
 * for all regular customers (401/403).
 */
export async function checkIsPlatformAdmin(): Promise<AdminMeResponse> {
  try {
    const currentUser = auth.currentUser;
    if (!currentUser) return { isAdmin: false };
    const idToken = await currentUser.getIdToken();
    const response = await fetch('/api/admin/me', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
      cache: 'no-store',
    });

    if (!response.ok) {
      return { isAdmin: false };
    }

    const data = await response.json().catch(() => null);
    if (data && data.isAdmin === true) {
      return {
        isAdmin: true,
        uid: data.uid,
        email: data.email,
        configuredViaEnv: Boolean(data.configuredViaEnv),
      };
    }
    return { isAdmin: false };
  } catch {
    return { isAdmin: false };
  }
}

export async function fetchAdminOverview(): Promise<AdminOverviewResponse> {
  let headers = await getAdminAuthHeaders(false);
  let response = await fetch('/api/admin/overview', {
    method: 'GET',
    headers,
    cache: 'no-store',
  });

  // If a cached JWT is stale or missing refreshed claims, retry once with a freshly issued ID token
  if (response.status === 401 || response.status === 500) {
    try {
      headers = await getAdminAuthHeaders(true);
      response = await fetch('/api/admin/overview', {
        method: 'GET',
        headers,
        cache: 'no-store',
      });
    } catch {
      // Keep original response error below
    }
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data?.error || `Admin overview failed (${response.status}).`);
    (err as any).status = response.status;
    (err as any).code = data?.code;
    (err as any).details = data?.details;
    throw err;
  }

  return data as AdminOverviewResponse;
}

export async function fetchAdminTenantHistory(tenantId: string): Promise<TenantHistoryResponse> {
  const headers = await getAdminAuthHeaders();
  const response = await fetch(
    `/api/admin/tenant-history?tenantId=${encodeURIComponent(tenantId)}`,
    {
      method: 'GET',
      headers,
      cache: 'no-store',
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data?.error || `Failed to load tenant history (${response.status}).`);
    (err as any).status = response.status;
    throw err;
  }

  return data as TenantHistoryResponse;
}

export async function activateManualSubscription(
  payload: ActivateManualSubscriptionPayload
): Promise<ActivateManualSubscriptionResult> {
  const headers = await getAdminAuthHeaders();
  const response = await fetch('/api/admin/activate-manual', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data?.error || `Manual activation failed (${response.status}).`);
    (err as any).status = response.status;
    throw err;
  }

  return data as ActivateManualSubscriptionResult;
}

export async function fetchAdminDeletionPreview(
  tenantId: string
): Promise<AdminDeletionPreviewResponse> {
  const headers = await getAdminAuthHeaders();
  const response = await fetch(
    `/api/admin/deletion-preview?tenantId=${encodeURIComponent(tenantId)}`,
    {
      method: 'GET',
      headers,
      cache: 'no-store',
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(
      data?.error || `Failed to inspect restaurant subscription status (${response.status}).`
    );
    (err as any).status = response.status;
    (err as any).code = data?.code;
    throw err;
  }

  return data as AdminDeletionPreviewResponse;
}

export async function cancelTenantSubscriptionAsAdmin(
  payload: AdminCancelSubscriptionPayload
): Promise<AdminCancelSubscriptionResponse> {
  const headers = await getAdminAuthHeaders();
  const response = await fetch('/api/admin/cancel-subscription', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(
      data?.error || `Failed to cancel Razorpay subscription (${response.status}).`
    );
    (err as any).status = response.status;
    (err as any).code = data?.code;
    throw err;
  }

  return data as AdminCancelSubscriptionResponse;
}

export async function deleteRestaurantAccountAsAdmin(
  payload: AdminDeleteRestaurantPayload
): Promise<AdminDeleteRestaurantResponse> {
  const headers = await getAdminAuthHeaders();
  const response = await fetch('/api/admin/delete-restaurant', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(
      data?.error || `Failed to delete restaurant account (${response.status}).`
    );
    (err as any).status = response.status;
    (err as any).code = data?.code;
    throw err;
  }

  return data as AdminDeleteRestaurantResponse;
}

export async function restoreRestaurantAccountAsAdmin(
  tenantId: string,
  reason?: string
): Promise<AdminRestoreRestaurantResponse> {
  const headers = await getAdminAuthHeaders();
  const response = await fetch('/api/admin/restore-restaurant', {
    method: 'POST',
    headers,
    body: JSON.stringify({ tenantId, reason }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(
      data?.error || `Failed to restore restaurant account (${response.status}).`
    );
    (err as any).status = response.status;
    (err as any).code = data?.code;
    throw err;
  }

  return data as AdminRestoreRestaurantResponse;
}

export async function purgeRestaurantOperationalDataAsAdmin(
  payload: AdminPurgeRestaurantPayload
): Promise<AdminPurgeRestaurantResponse> {
  const headers = await getAdminAuthHeaders();
  const response = await fetch('/api/admin/purge-restaurant', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(
      data?.error || `Failed to purge restaurant operational data (${response.status}).`
    );
    (err as any).status = response.status;
    (err as any).code = data?.code;
    throw err;
  }

  return data as AdminPurgeRestaurantResponse;
}

