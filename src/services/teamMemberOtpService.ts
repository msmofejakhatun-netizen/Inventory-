import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  setPersistence,
  inMemoryPersistence,
  RecaptchaVerifier,
  signInWithPhoneNumber,
  signOut,
  type Auth,
  type ConfirmationResult,
} from 'firebase/auth';
import { auth as primaryAuth, firebaseConfig } from '../firebase/config';
import type { CountryDialOption } from '../utils/phoneNormalization';
import type { CustomPermissionsMap, UserRole } from '../types';

const SECONDARY_APP_NAME = 'stoqo-member-otp';

let secondaryAuthInstance: Auth | null = null;
let activeRecaptchaVerifier: RecaptchaVerifier | null = null;

function logSanitizedOtpError(
  stage: 'send_otp' | 'confirm_otp' | 'verify_backend' | 'authorize_member',
  details: { code?: string; httpStatus?: number; reason?: string }
): void {
  // Never log OTP codes, ID tokens, or sensitive credentials.
  console.error(`[STOQO Phone OTP] ${stage} failed`, {
    code: details.code || 'UNKNOWN',
    ...(details.httpStatus ? { httpStatus: details.httpStatus } : {}),
    ...(details.reason ? { reason: details.reason } : {}),
  });
}

/**
 * Lazily initializes an isolated secondary Firebase Auth instance using in-memory persistence.
 * This allows Firebase Phone OTP verification for a new/existing team member WITHOUT EVER
 * signing out or disturbing the currently logged-in Restaurant Owner/Manager session.
 */
async function getIsolatedMemberOtpAuth(): Promise<Auth> {
  if (!secondaryAuthInstance) {
    const existingApp: FirebaseApp | undefined = getApps().find(
      (a) => a.name === SECONDARY_APP_NAME
    );
    const secondaryApp = existingApp || initializeApp(firebaseConfig, SECONDARY_APP_NAME);
    secondaryAuthInstance = getAuth(secondaryApp);
  }
  await setPersistence(secondaryAuthInstance, inMemoryPersistence);
  return secondaryAuthInstance;
}

export function clearTeamMemberOtpRecaptcha(containerId?: string): void {
  if (activeRecaptchaVerifier) {
    try {
      activeRecaptchaVerifier.clear();
    } catch {
      // Ignore if already cleared
    }
    activeRecaptchaVerifier = null;
  }
  if (containerId && typeof document !== 'undefined') {
    const containerEl = document.getElementById(containerId);
    if (containerEl) {
      containerEl.innerHTML = '';
    }
  }
}

export function isExpiredOtpError(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return (
    code === 'auth/code-expired' ||
    code === 'auth/session-expired' ||
    code === 'auth/missing-verification-id' ||
    msg.includes('auth/code-expired') ||
    msg.includes('auth/session-expired')
  );
}

export function formatTeamPhoneOtpError(err: any): string {
  const code = String(err?.code || '');
  const rawMessage = String(err?.message || '');
  const lowerMsg = rawMessage.toLowerCase();

  // Invalid OTP
  if (
    code === 'auth/invalid-verification-code' ||
    code === 'auth/missing-verification-code' ||
    rawMessage.includes('auth/invalid-verification-code')
  ) {
    return 'Invalid 6-digit OTP code. Please check the SMS and try again.';
  }

  // Expired OTP / session
  if (
    code === 'auth/code-expired' ||
    code === 'auth/session-expired' ||
    code === 'auth/missing-verification-id' ||
    rawMessage.includes('auth/code-expired') ||
    rawMessage.includes('auth/session-expired')
  ) {
    return 'This OTP has expired. Please click "Resend OTP" to request a new code.';
  }

  // Too many requests / SMS quota
  if (code === 'auth/too-many-requests' || rawMessage.includes('auth/too-many-requests')) {
    return 'Too many OTP attempts. Please wait a few minutes and try again.';
  }
  if (code === 'auth/quota-exceeded' || rawMessage.includes('auth/quota-exceeded')) {
    return 'SMS quota exceeded for this Firebase project. Please try again later.';
  }

  // Invalid phone number
  if (
    code === 'auth/invalid-phone-number' ||
    code === 'INVALID_PHONE' ||
    rawMessage.includes('auth/invalid-phone-number')
  ) {
    return 'Invalid mobile number format. Please check the country code and mobile digits.';
  }

  // reCAPTCHA failure
  if (
    code === 'auth/captcha-check-failed' ||
    code === 'auth/missing-client-identifier' ||
    code === 'RECAPTCHA_CONTAINER_MISSING' ||
    rawMessage.includes('auth/captcha-check-failed') ||
    lowerMsg.includes('recaptcha')
  ) {
    return 'reCAPTCHA verification failed. Please click "Resend OTP" or refresh the page and try again.';
  }

  // Firebase configuration or authorization errors
  if (code === 'auth/operation-not-allowed' || rawMessage.includes('auth/operation-not-allowed')) {
    return 'Firebase Phone Authentication is not enabled in Firebase Console.';
  }
  if (
    code === 'auth/unauthorized-domain' ||
    code === 'auth/app-not-authorized' ||
    code === 'auth/invalid-api-key' ||
    code === 'auth/invalid-app-credential' ||
    rawMessage.includes('auth/unauthorized-domain') ||
    rawMessage.includes('auth/app-not-authorized') ||
    rawMessage.includes('auth/invalid-app-credential')
  ) {
    return 'Firebase Phone Authentication is not authorized for this domain or app configuration. Please verify Authorized Domains in Firebase Console.';
  }
  if (code === 'UNAUTHORIZED' || code === 'INVALID_TOKEN') {
    return 'Your session expired. Please sign in again and retry.';
  }
  if (code === 'FORBIDDEN_ROLE' || code === 'FORBIDDEN_TENANT') {
    return rawMessage || 'You do not have permission to verify or add team members for this restaurant.';
  }
  if (code === 'OTP_PROOF_PERMISSION_DENIED') {
    return 'Firestore denied saving the mobile OTP verification proof. Please check deployed security rules.';
  }
  if (code === 'CONFIG_ERROR') {
    return 'Server Firebase configuration is unavailable. Please contact support.';
  }

  // Network failure
  if (
    code === 'auth/network-request-failed' ||
    code === 'NETWORK_ERROR' ||
    rawMessage.includes('auth/network-request-failed') ||
    lowerMsg.includes('failed to fetch') ||
    lowerMsg.includes('networkerror') ||
    lowerMsg.includes('load failed')
  ) {
    return 'Network error while verifying OTP. Please check your internet connection and try again.';
  }

  // Server/API unavailable
  if (code === 'API_UNAVAILABLE' || code === 'OTP_PROOF_FAILED') {
    return rawMessage || 'Server error while confirming mobile OTP verification. Please try again.';
  }

  return rawMessage || 'Mobile OTP verification failed. Please try again.';
}

/**
 * Sends a Firebase Phone Auth SMS OTP to the target team member's E.164 mobile number
 * on the isolated secondary Firebase Auth app.
 * Always cleans up any previous RecaptchaVerifier and creates a fresh ConfirmationResult.
 */
export async function sendTeamMemberPhoneOtp(
  e164Phone: string,
  recaptchaContainerId: string
): Promise<ConfirmationResult> {
  if (typeof document === 'undefined' || !document.getElementById(recaptchaContainerId)) {
    const err = new Error('reCAPTCHA container is not ready. Please reopen the modal and try again.');
    (err as any).code = 'RECAPTCHA_CONTAINER_MISSING';
    logSanitizedOtpError('send_otp', { code: 'RECAPTCHA_CONTAINER_MISSING' });
    throw err;
  }

  const memberAuth = await getIsolatedMemberOtpAuth();
  clearTeamMemberOtpRecaptcha(recaptchaContainerId);

  const verifier = new RecaptchaVerifier(memberAuth, recaptchaContainerId, {
    size: 'invisible',
    callback: () => {
      // reCAPTCHA solved
    },
    'expired-callback': () => {
      clearTeamMemberOtpRecaptcha(recaptchaContainerId);
    },
  });
  activeRecaptchaVerifier = verifier;

  try {
    return await signInWithPhoneNumber(memberAuth, e164Phone, verifier);
  } catch (err: any) {
    logSanitizedOtpError('send_otp', { code: String(err?.code || 'SEND_FAILED') });
    clearTeamMemberOtpRecaptcha(recaptchaContainerId);
    throw err;
  }
}

export interface VerifiedMemberPhoneResult {
  ok: true;
  verifiedUid: string;
  verifiedPhone: string;
  displayName: string | null;
  isExistingAccount: boolean;
  belongsToOtherRestaurant: boolean;
  verifiedAt: string;
  /** Held strictly in transient JS memory ref; never logged, persisted, or rendered in UI. */
  proofToken: string;
}

async function getOwnerAuthHeaders(): Promise<Record<string, string>> {
  const currentOwner = primaryAuth.currentUser;
  if (!currentOwner) {
    const err = new Error('Your session has expired. Please sign in again.');
    (err as any).code = 'UNAUTHORIZED';
    throw err;
  }
  const ownerIdToken = await currentOwner.getIdToken();
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${ownerIdToken}`,
  };
}

/**
 * Verifies the 6-digit SMS OTP via Firebase Phone Auth on the isolated secondary app,
 * immediately signs out the secondary app, and validates the cryptographic proof on the backend.
 * Never logs or exposes OTP codes or authentication tokens.
 */
export async function confirmTeamMemberPhoneOtp(params: {
  restaurantId: string;
  e164Phone: string;
  countryCode: CountryDialOption['code'];
  otpCode: string;
  confirmationResult: ConfirmationResult | null;
  fullName?: string;
  /**
   * Optional Firebase-confirmed ID token retained in memory ONLY when Firebase
   * `confirmationResult.confirm()` already succeeded and the subsequent backend
   * verification call failed transiently (e.g. network drop). Never bypasses Firebase OTP.
   */
  alreadyConfirmedProofToken?: string | null;
}): Promise<VerifiedMemberPhoneResult> {
  let memberPhoneIdToken =
    typeof params.alreadyConfirmedProofToken === 'string' &&
    params.alreadyConfirmedProofToken.trim().length >= 20
      ? params.alreadyConfirmedProofToken.trim()
      : '';

  if (!memberPhoneIdToken) {
    const cleanedOtp = params.otpCode.replace(/\D/g, '');
    if (!/^\d{6}$/.test(cleanedOtp)) {
      const err = new Error('Please enter the 6-digit verification code.');
      (err as any).code = 'auth/missing-verification-code';
      throw err;
    }

    if (!params.confirmationResult) {
      const err = new Error('OTP session is missing or expired. Please request a new OTP.');
      (err as any).code = 'auth/missing-verification-id';
      logSanitizedOtpError('confirm_otp', { code: 'auth/missing-verification-id' });
      throw err;
    }

    const memberAuth = await getIsolatedMemberOtpAuth();

    try {
      const credential = await params.confirmationResult.confirm(cleanedOtp);
      memberPhoneIdToken = await credential.user.getIdToken(true);
    } catch (err: any) {
      logSanitizedOtpError('confirm_otp', { code: String(err?.code || 'CONFIRM_FAILED') });
      throw err;
    } finally {
      // Always clear isolated secondary session immediately so owner session stays untouched
      await signOut(memberAuth).catch(() => {});
    }
  }

  let res: Response;
  try {
    const headers = await getOwnerAuthHeaders();
    res = await fetch('/api/team/verify-phone-otp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        restaurantId: params.restaurantId,
        phone: params.e164Phone,
        countryCode: params.countryCode,
        memberPhoneIdToken,
        fullName: params.fullName,
      }),
    });
  } catch (networkErr: any) {
    const code = String(networkErr?.code || 'NETWORK_ERROR');
    logSanitizedOtpError('verify_backend', { code, reason: 'network_fetch_failed' });
    const err = new Error('Network error while confirming mobile OTP verification. Please retry.');
    (err as any).code = code;
    (err as any).confirmedProofToken = memberPhoneIdToken;
    throw err;
  }

  let data: Record<string, any> = {};
  let parsedJson = false;
  try {
    data = await res.json();
    parsedJson = true;
  } catch {
    data = {};
  }

  if (!res.ok) {
    const serverCode =
      typeof data.code === 'string' && data.code.trim()
        ? data.code.trim()
        : !parsedJson
        ? 'API_UNAVAILABLE'
        : `HTTP_${res.status}`;
    logSanitizedOtpError('verify_backend', {
      code: serverCode,
      httpStatus: res.status,
      reason: parsedJson ? 'api_rejected' : 'non_json_error_response',
    });

    const fallbackMsg = !parsedJson
      ? `Verification service returned an unexpected server error (HTTP ${res.status}). Please try again.`
      : 'Failed to confirm mobile OTP verification.';
    const err = new Error(typeof data.error === 'string' && data.error.trim() ? data.error : fallbackMsg);
    (err as any).code = serverCode;
    (err as any).httpStatus = res.status;

    // Preserve the already-verified Firebase token ONLY for transient server/network errors so
    // clicking Verify OTP again can retry backend confirmation without failing with code-expired.
    if (res.status >= 500 || serverCode === 'API_UNAVAILABLE') {
      (err as any).confirmedProofToken = memberPhoneIdToken;
    }
    throw err;
  }

  return {
    ok: true,
    verifiedUid: String(data.verifiedUid),
    verifiedPhone: String(data.verifiedPhone || params.e164Phone),
    displayName: data.displayName || null,
    isExistingAccount: Boolean(data.isExistingAccount),
    belongsToOtherRestaurant: Boolean(data.belongsToOtherRestaurant),
    verifiedAt: String(data.verifiedAt || new Date().toISOString()),
    proofToken: memberPhoneIdToken,
  };
}

export interface AuthorizeTeamMemberRequest {
  restaurantId: string;
  fullName: string;
  phone?: string;
  email?: string;
  countryCode?: CountryDialOption['code'];
  role: UserRole;
  departmentId?: string | null;
  departmentName?: string | null;
  permissions?: CustomPermissionsMap;
  confirmExistingAccount?: boolean;
  memberPhoneIdToken?: string | null;
}

export interface AuthorizeTeamMemberResponse {
  ok: boolean;
  memberId?: string;
  authorizationId?: string;
  resolvedUid?: string | null;
  membershipStatus?: 'ACTIVE' | 'INVITED';
  isExistingAccount?: boolean;
  belongsToOtherRestaurant?: boolean;
  phoneVerified?: boolean;
  requiresExistingAccountConfirmation?: boolean;
  code?: string;
  error?: string;
}

export async function authorizeTeamMemberApi(
  payload: AuthorizeTeamMemberRequest
): Promise<AuthorizeTeamMemberResponse> {
  let res: Response;
  try {
    const headers = await getOwnerAuthHeaders();
    res = await fetch('/api/team/authorize-member', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
  } catch (networkErr: any) {
    const code = String(networkErr?.code || 'NETWORK_ERROR');
    logSanitizedOtpError('authorize_member', { code, reason: 'network_fetch_failed' });
    return {
      ok: false,
      code,
      error: 'Network error while authorizing team member. Please check your connection and try again.',
    };
  }

  let data: Record<string, any> = {};
  let parsedJson = false;
  try {
    data = await res.json();
    parsedJson = true;
  } catch {
    data = {};
  }

  if (!res.ok) {
    const code =
      typeof data.code === 'string' && data.code.trim()
        ? data.code.trim()
        : !parsedJson
        ? 'API_UNAVAILABLE'
        : `HTTP_${res.status}`;
    logSanitizedOtpError('authorize_member', {
      code,
      httpStatus: res.status,
      reason: parsedJson ? 'api_rejected' : 'non_json_error_response',
    });
    return {
      ok: false,
      code,
      error:
        typeof data.error === 'string' && data.error.trim()
          ? data.error
          : `Unable to authorize team member (HTTP ${res.status}). Please try again.`,
      requiresExistingAccountConfirmation: Boolean(data.requiresExistingAccountConfirmation),
      resolvedUid: data.resolvedUid || null,
    };
  }

  return {
    ok: true,
    memberId: data.memberId,
    authorizationId: data.authorizationId,
    resolvedUid: data.resolvedUid || null,
    membershipStatus: data.membershipStatus,
    isExistingAccount: Boolean(data.isExistingAccount),
    belongsToOtherRestaurant: Boolean(data.belongsToOtherRestaurant),
    phoneVerified: Boolean(data.phoneVerified),
  };
}
