import {
  SUPPORTED_COUNTRIES,
  normalizeAndValidatePhoneNumber,
  type CountryDialOption,
} from './phoneNormalization.js';

export type MemberIdentifierKind = 'EMAIL' | 'PHONE' | 'UID';

export interface ParsedMemberIdentifier {
  kind: MemberIdentifierKind;
  normalizedValue: string;
  email?: string;
  phone?: string;
  targetUid?: string;
  lookupId: string;
  error?: string;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function pureSha256Hex(input: string): string {
  const utf8 = new TextEncoder().encode(input);
  const bitLen = utf8.length * 8;
  const paddedLen = Math.ceil((utf8.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(utf8);
  buf[utf8.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const W = new Uint32Array(64);
  const rotr = (n: number, x: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(7, W[i - 15]) ^ rotr(18, W[i - 15]) ^ (W[i - 15] >>> 3);
      const s1 = rotr(17, W[i - 2]) ^ rotr(19, W[i - 2]) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + W[i]) >>> 0;
      const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }

  return Array.from(H)
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

export async function sha256Hex(input: string): Promise<string> {
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    try {
      const encoded = new TextEncoder().encode(input);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      // Fallback to pure JS SHA-256
    }
  }
  return pureSha256Hex(input);
}

export function normalizeEmailAddress(email?: string | null): string {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

export function normalizePhoneE164Loose(
  rawPhone?: string | null,
  preferredCountry: CountryDialOption['code'] = 'IN'
): { valid: boolean; e164: string; error?: string } {
  const raw = typeof rawPhone === 'string' ? rawPhone.trim() : '';
  if (!raw) {
    return { valid: false, e164: '', error: 'Phone number is required.' };
  }

  // If already starts with '+', match country dial code automatically if possible
  if (raw.startsWith('+')) {
    const digitsOnly = raw.replace(/\D/g, '');
    const matchedCountry = SUPPORTED_COUNTRIES.find((c) => digitsOnly.startsWith(c.digitsPrefix));
    if (matchedCountry) {
      const normalized = normalizeAndValidatePhoneNumber(raw, matchedCountry.code);
      if (normalized.isValid) {
        return { valid: true, e164: normalized.e164 };
      }
      return { valid: false, e164: '', error: normalized.error };
    }
    // Generic valid international E.164 (+<8..15 digits>)
    if (/^\+[1-9]\d{7,14}$/.test(`+${digitsOnly}`)) {
      return { valid: true, e164: `+${digitsOnly}` };
    }
    return {
      valid: false,
      e164: '',
      error: 'Please enter a valid international phone number (e.g. +919800463754).',
    };
  }

  const res = normalizeAndValidatePhoneNumber(raw, preferredCountry);
  return {
    valid: res.isValid,
    e164: res.e164,
    error: res.error,
  };
}

export async function buildEmailLookupId(email: string): Promise<string> {
  const norm = normalizeEmailAddress(email);
  return `email_${await sha256Hex(norm)}`;
}

export async function buildPhoneLookupId(e164Phone: string): Promise<string> {
  const norm = e164Phone.trim();
  return `phone_${await sha256Hex(norm)}`;
}

export function buildUidLookupId(uid: string): string {
  return `uid_${uid.trim()}`;
}

export async function parseAndBuildIdentifierLookup(params: {
  mode: MemberIdentifierKind;
  value: string;
  countryCode?: CountryDialOption['code'];
}): Promise<ParsedMemberIdentifier> {
  const raw = params.value.trim();
  const mode = params.mode;

  if (mode === 'EMAIL') {
    const email = normalizeEmailAddress(raw);
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email || !emailRegex.test(email)) {
      return {
        kind: 'EMAIL',
        normalizedValue: email,
        lookupId: '',
        error: 'Please enter a valid email address.',
      };
    }
    return {
      kind: 'EMAIL',
      normalizedValue: email,
      email,
      lookupId: await buildEmailLookupId(email),
    };
  }

  if (mode === 'PHONE') {
    const phoneRes = normalizePhoneE164Loose(raw, params.countryCode || 'IN');
    if (!phoneRes.valid || !phoneRes.e164) {
      return {
        kind: 'PHONE',
        normalizedValue: '',
        lookupId: '',
        error: phoneRes.error || 'Please enter a valid phone number.',
      };
    }
    return {
      kind: 'PHONE',
      normalizedValue: phoneRes.e164,
      phone: phoneRes.e164,
      lookupId: await buildPhoneLookupId(phoneRes.e164),
    };
  }

  // UID mode
  if (!raw || raw.length < 6 || raw.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(raw)) {
    return {
      kind: 'UID',
      normalizedValue: raw,
      lookupId: '',
      error: 'Please enter a valid Firebase User ID (6-128 alphanumeric characters).',
    };
  }
  return {
    kind: 'UID',
    normalizedValue: raw,
    targetUid: raw,
    lookupId: buildUidLookupId(raw),
  };
}
