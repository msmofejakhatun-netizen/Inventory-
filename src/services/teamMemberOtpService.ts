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

export function formatTeamPhoneOtpError(err: any): string {
  const code = String(err?.code || '');
  const rawMessage = String(err?.message || '');

  if (code === 'auth/invalid-phone-number' || rawMessage.includes('auth/invalid-phone-number')) {
    return 'Invalid mobile number format. Please check the country code and mobile digits.';
  }
  if (code === 'auth/too-many-requests' || rawMessage.includes('auth/too-many-requests')) {
    return 'Too many OTP attempts. Please wait a few minutes and try again.';
  }
  if (code === 'auth/captcha-check-failed' || rawMessage.includes('auth/captcha-check-failed')) {
    return 'reCAPTCHA verification failed. Please refresh the page and try again.';
  }
  if (code === 'auth/operation-not-allowed' || rawMessage.includes('auth/operation-not-allowed')) {
    return 'Firebase Phone Authentication is not enabled for this project.';
  }
  if (code === 'auth/quota-exceeded' || rawMessage.includes('auth/quota-exceeded')) {
    return 'SMS quota exceeded for this Firebase project. Please try again later.';
  }
  if (
    code === 'auth/invalid-verification-code' ||
    rawMessage.includes('auth/invalid-verification-code')
  ) {
    return 'Invalid 6-digit OTP code. Please check the SMS and try again.';
  }
  if (code === 'auth/code-expired' || rawMessage.includes('auth/code-expired')) {
    return 'OTP has expired. Please request a new verification code.';
  }
  if (code === 'auth/session-expired' || rawMessage.includes('auth/session-expired')) {
    return 'OTP session expired. Please request a new OTP.';
  }
  return rawMessage || 'Mobile OTP verification failed. Please try again.';
}

/**
 * Sends a Firebase Phone Auth SMS OTP to the target team member's E.164 mobile number
 * on the isolated secondary Firebase Auth app.
 */
export async function sendTeamMemberPhoneOtp(
  e164Phone: string,
  recaptchaContainerId: string
): Promise<ConfirmationResult> {
  const memberAuth = await getIsolatedMemberOtpAuth();
  clearTeamMemberOtpRecaptcha(recaptchaContainerId);

  const verifier = new RecaptchaVerifier(memberAuth, recaptchaContainerId, {
    size: 'invisible',
    callback: () => {
      // reCAPTCHA solved
    },
  });
  activeRecaptchaVerifier = verifier;

  try {
    return await signInWithPhoneNumber(memberAuth, e164Phone, verifier);
  } catch (err) {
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
    throw new Error('Your session has expired. Please sign in again.');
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
  confirmationResult: ConfirmationResult;
  fullName?: string;
}): Promise<VerifiedMemberPhoneResult> {
  const cleanedOtp = params.otpCode.replace(/\D/g, '');
  if (cleanedOtp.length !== 6) {
    throw new Error('Please enter the 6-digit verification code.');
  }

  const memberAuth = await getIsolatedMemberOtpAuth();
  let memberPhoneIdToken = '';

  try {
    const credential = await params.confirmationResult.confirm(cleanedOtp);
    memberPhoneIdToken = await credential.user.getIdToken(true);
  } finally {
    // Always clear isolated secondary session immediately
    await signOut(memberAuth).catch(() => {});
  }

  const headers = await getOwnerAuthHeaders();
  const res = await fetch('/api/team/verify-phone-otp', {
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

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'Failed to confirm mobile OTP verification.');
    (err as any).code = data.code;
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
  const headers = await getOwnerAuthHeaders();
  const res = await fetch('/api/team/authorize-member', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      ok: false,
      code: data.code,
      error: data.error || 'Unable to authorize team member.',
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
