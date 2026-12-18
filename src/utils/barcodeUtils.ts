import type { BarcodeFormat, Item, SecondaryBarcodeMapping } from '../types';

export interface PackageUnitPreset {
  value: string;
  label: string;
  defaultFactor: number;
}

export const BARCODE_PACKAGE_UNIT_PRESETS: PackageUnitPreset[] = [
  { value: 'packet', label: 'Packet', defaultFactor: 1 },
  { value: 'box', label: 'Box', defaultFactor: 1 },
  { value: 'bottle', label: 'Bottle', defaultFactor: 1 },
  { value: 'carton', label: 'Carton', defaultFactor: 12 },
  { value: 'piece', label: 'Piece', defaultFactor: 1 },
  { value: 'Kg', label: 'Kg', defaultFactor: 1 },
  { value: 'g', label: 'g (Gram)', defaultFactor: 0.001 },
  { value: 'Ltr', label: 'Ltr (Litre)', defaultFactor: 1 },
  { value: 'ml', label: 'ml (Millilitre)', defaultFactor: 0.001 },
];

export const BARCODE_FORMAT_LABELS: Record<BarcodeFormat, string> = {
  EAN13: 'EAN-13',
  EAN8: 'EAN-8',
  UPCA: 'UPC-A',
  CODE128: 'Code 128',
  QR: 'QR Code',
};

export const ALL_BARCODE_FORMATS: BarcodeFormat[] = [
  'EAN13',
  'EAN8',
  'UPCA',
  'CODE128',
  'QR',
];

/**
 * Pure synchronous SHA-256 hex digest (works identically in Browser and Node/tsx)
 * so Firestore barcode uniqueness keys are always fixed-length valid IDs (67 chars).
 */
export function sha256Hex(input: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(++i);
      const cp = 0x10000 + (((code - 0xd800) << 10) | (low - 0xdc00));
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }

  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while ((bytes.length % 64) !== 56) {
    bytes.push(0);
  }
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  for (let shift = 24; shift >= 0; shift -= 8) bytes.push((highBits >>> shift) & 0xff);
  for (let shift = 24; shift >= 0; shift -= 8) bytes.push((lowBits >>> shift) & 0xff);

  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  const H = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];

  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  const W = new Uint32Array(64);
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      W[i] =
        (bytes[offset + i * 4] << 24) |
        (bytes[offset + i * 4 + 1] << 16) |
        (bytes[offset + i * 4 + 2] << 8) |
        bytes[offset + i * 4 + 3];
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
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

  return H.map((word) => word.toString(16).padStart(8, '0')).join('');
}

export function normalizeBarcodeValue(rawCode: string): string {
  return String(rawCode || '').trim();
}

export function normalizeBarcodeForLookup(rawCode: string): string {
  return normalizeBarcodeValue(rawCode).toUpperCase();
}

/**
 * Deterministic Firestore-safe document ID for `/restaurants/{restaurantId}/barcodes/{key}`
 * Matching `^[a-zA-Z0-9_-]{1,128}$` for arbitrary EAN/Code128/QR payloads.
 */
export function buildBarcodeRegistryKey(rawCode: string): string {
  const normalized = normalizeBarcodeForLookup(rawCode);
  return `bk_${sha256Hex(normalized)}`;
}

export function computeEan13CheckDigit(first12Digits: string): string {
  if (!/^\d{12}$/.test(first12Digits)) {
    throw new Error('EAN-13 check digit calculation requires exactly 12 digits.');
  }
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const digit = Number(first12Digits[i]);
    sum += i % 2 === 0 ? digit : digit * 3;
  }
  const mod = sum % 10;
  return String(mod === 0 ? 0 : 10 - mod);
}

export function validateEan13(rawCode: string): { valid: boolean; error?: string } {
  const code = normalizeBarcodeValue(rawCode);
  if (!/^\d{13}$/.test(code)) {
    return { valid: false, error: 'EAN-13 barcode must be exactly 13 numeric digits.' };
  }
  const expected = computeEan13CheckDigit(code.slice(0, 12));
  if (code[12] !== expected) {
    return {
      valid: false,
      error: `Invalid EAN-13 check digit (expected ${expected} at position 13).`,
    };
  }
  return { valid: true };
}

export function computeEan8CheckDigit(first7Digits: string): string {
  if (!/^\d{7}$/.test(first7Digits)) {
    throw new Error('EAN-8 check digit calculation requires exactly 7 digits.');
  }
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    const digit = Number(first7Digits[i]);
    // Weight from left for 7 digits: 3, 1, 3, 1, 3, 1, 3
    sum += i % 2 === 0 ? digit * 3 : digit;
  }
  const mod = sum % 10;
  return String(mod === 0 ? 0 : 10 - mod);
}

export function validateEan8(rawCode: string): { valid: boolean; error?: string } {
  const code = normalizeBarcodeValue(rawCode);
  if (!/^\d{8}$/.test(code)) {
    return { valid: false, error: 'EAN-8 barcode must be exactly 8 numeric digits.' };
  }
  const expected = computeEan8CheckDigit(code.slice(0, 7));
  if (code[7] !== expected) {
    return {
      valid: false,
      error: `Invalid EAN-8 check digit (expected ${expected} at position 8).`,
    };
  }
  return { valid: true };
}

export function computeUpcACheckDigit(first11Digits: string): string {
  if (!/^\d{11}$/.test(first11Digits)) {
    throw new Error('UPC-A check digit calculation requires exactly 11 digits.');
  }
  let oddSum = 0;
  let evenSum = 0;
  for (let i = 0; i < 11; i++) {
    const digit = Number(first11Digits[i]);
    if (i % 2 === 0) oddSum += digit;
    else evenSum += digit;
  }
  const total = oddSum * 3 + evenSum;
  const mod = total % 10;
  return String(mod === 0 ? 0 : 10 - mod);
}

export function validateUpcA(rawCode: string): { valid: boolean; error?: string } {
  const code = normalizeBarcodeValue(rawCode);
  if (!/^\d{12}$/.test(code)) {
    return { valid: false, error: 'UPC-A barcode must be exactly 12 numeric digits.' };
  }
  const expected = computeUpcACheckDigit(code.slice(0, 11));
  if (code[11] !== expected) {
    return {
      valid: false,
      error: `Invalid UPC-A check digit (expected ${expected} at position 12).`,
    };
  }
  return { valid: true };
}

export function validateBarcodeByFormat(
  rawCode: string,
  format: BarcodeFormat
): { valid: boolean; normalized: string; error?: string } {
  const code = normalizeBarcodeValue(rawCode);
  if (!code) {
    return { valid: false, normalized: '', error: 'Barcode value cannot be empty.' };
  }
  if (code.length > 500) {
    return { valid: false, normalized: code, error: 'Barcode payload must be 500 characters or less.' };
  }

  switch (format) {
    case 'EAN13': {
      const check = validateEan13(code);
      return { valid: check.valid, normalized: code, error: check.error };
    }
    case 'EAN8': {
      const check = validateEan8(code);
      return { valid: check.valid, normalized: code, error: check.error };
    }
    case 'UPCA': {
      const check = validateUpcA(code);
      return { valid: check.valid, normalized: code, error: check.error };
    }
    case 'CODE128': {
      if (code.length > 80) {
        return { valid: false, normalized: code, error: 'Code 128 supports up to 80 characters.' };
      }
      if (!/^[\x20-\x7E]+$/.test(code)) {
        return {
          valid: false,
          normalized: code,
          error: 'Code 128 only allows standard printable ASCII characters.',
        };
      }
      return { valid: true, normalized: code };
    }
    case 'QR': {
      return { valid: true, normalized: code };
    }
  }
}

/**
 * Infers the most likely barcode format for an arbitrary scanned or entered string.
 */
export function detectBarcodeFormat(rawCode: string): BarcodeFormat {
  const code = normalizeBarcodeValue(rawCode);
  if (/^\d{13}$/.test(code) && validateEan13(code).valid) return 'EAN13';
  if (/^\d{12}$/.test(code) && validateUpcA(code).valid) return 'UPCA';
  if (/^\d{8}$/.test(code) && validateEan8(code).valid) return 'EAN8';
  if (/^STOQO:/i.test(code) || code.startsWith('{') || code.includes('\n') || code.length > 48) {
    return 'QR';
  }
  if (/^[\x20-\x7E]{1,80}$/.test(code)) {
    return 'CODE128';
  }
  return 'QR';
}

export function collectExistingBarcodes(items: Item[]): Set<string> {
  const set = new Set<string>();
  for (const item of items) {
    if (item.barcode) set.add(normalizeBarcodeForLookup(item.barcode));
    if (item.internalItemCode) set.add(normalizeBarcodeForLookup(item.internalItemCode));
    if (Array.isArray(item.secondaryBarcodes)) {
      for (const sec of item.secondaryBarcodes) {
        if (sec?.code) set.add(normalizeBarcodeForLookup(sec.code));
      }
    }
  }
  return set;
}

/**
 * Generates a unique GS1 in-store EAN-13 code (prefix 29 + 10 random/hash digits + valid check digit).
 */
export function generateUniqueStoqoEan13(
  restaurantId: string,
  existingBarcodes?: ReadonlySet<string>
): string {
  const storeDigits = sha256Hex(restaurantId || 'stoqo')
    .replace(/[a-f]/g, (ch) => String((ch.charCodeAt(0) - 87) % 10))
    .slice(0, 4)
    .padEnd(4, '0');

  for (let attempt = 0; attempt < 50; attempt++) {
    const rand = String(Math.floor(100000 + Math.random() * 900000));
    const body12 = `29${storeDigits}${rand}`.slice(0, 12);
    const candidate = `${body12}${computeEan13CheckDigit(body12)}`;
    if (!existingBarcodes || !existingBarcodes.has(candidate)) {
      return candidate;
    }
  }
  const fallback12 = `29${String(Date.now()).slice(-10).padStart(10, '0')}`;
  return `${fallback12}${computeEan13CheckDigit(fallback12)}`;
}

/**
 * Generates a unique STOQO Code 128 SKU string e.g. `STQ-482910`.
 */
export function generateUniqueStoqoCode128(
  existingBarcodes?: ReadonlySet<string>
): string {
  for (let attempt = 0; attempt < 50; attempt++) {
    const suffix = String(Math.floor(100000 + Math.random() * 900000));
    const candidate = `STQ-${suffix}`;
    if (!existingBarcodes || !existingBarcodes.has(candidate.toUpperCase())) {
      return candidate;
    }
  }
  return `STQ-${String(Date.now()).slice(-7)}`;
}

export function generateInternalItemCode(
  itemName: string,
  existingCodes?: ReadonlySet<string>
): string {
  const slug = (itemName || 'ITEM')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 3)
    .padEnd(3, 'X');

  for (let attempt = 0; attempt < 50; attempt++) {
    const num = String(Math.floor(1000 + Math.random() * 9000));
    const candidate = `STQ-${slug}-${num}`;
    if (!existingCodes || !existingCodes.has(candidate)) {
      return candidate;
    }
  }
  return `STQ-${slug}-${String(Date.now()).slice(-5)}`;
}

/**
 * Generates a crisp compact STOQO QR code payload tied unambiguously to the item.
 */
export function generateStoqoQrPayload(params: {
  itemId: string;
  internalItemCode?: string;
}): string {
  const code = (params.internalItemCode || generateUniqueStoqoCode128()).trim();
  return `STOQO:ITEM:${params.itemId}:${code}`;
}

export function computeConvertedStockQuantity(
  scannedCount: number,
  conversionFactor: number = 1
): number {
  const qty = Number(scannedCount);
  const factor = Number(conversionFactor);
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  if (!Number.isFinite(factor) || factor <= 0) return Number(qty.toFixed(3));
  return Number((qty * factor).toFixed(3));
}

export function formatPackConversionSummary(params: {
  packageUnitLabel?: string;
  conversionFactor?: number;
  baseUnit: string;
}): string {
  const factor =
    Number.isFinite(Number(params.conversionFactor)) && Number(params.conversionFactor) > 0
      ? Number(params.conversionFactor)
      : 1;
  const packLabel = (params.packageUnitLabel || '').trim() || params.baseUnit || 'unit';
  return `1 ${packLabel} = ${factor} ${params.baseUnit}`;
}

export interface BarcodeLookupMatch {
  item: Item;
  matchedBarcode: string;
  matchedFormat: BarcodeFormat;
  packageUnitLabel: string;
  conversionFactor: number;
  matchedVia: 'PRIMARY' | 'SECONDARY' | 'INTERNAL_CODE' | 'QR_PAYLOAD';
}

/**
 * Matches a scanned barcode or QR payload against the active restaurant's inventory items.
 * Never returns inactive items unless explicitly matched only if active; prioritizes active items.
 */
export function findItemByScannedBarcode(
  items: Item[],
  rawScannedCode: string,
  options?: { includeInactive?: boolean }
): BarcodeLookupMatch | null {
  const raw = normalizeBarcodeValue(rawScannedCode);
  if (!raw) return null;
  const upper = raw.toUpperCase();

  const eligibleItems = options?.includeInactive
    ? items
    : items.filter((it) => String(it.status ?? 'active').toLowerCase() !== 'inactive');

  // 1. Direct primary barcode match
  for (const item of eligibleItems) {
    if (item.barcode && normalizeBarcodeForLookup(item.barcode) === upper) {
      return {
        item,
        matchedBarcode: item.barcode,
        matchedFormat: item.barcodeFormat || detectBarcodeFormat(item.barcode),
        packageUnitLabel: item.packageUnitLabel || item.unit,
        conversionFactor:
          Number(item.packageConversionFactor) > 0 ? Number(item.packageConversionFactor) : 1,
        matchedVia: 'PRIMARY',
      };
    }
  }

  // 2. Secondary pack barcode match
  for (const item of eligibleItems) {
    if (!Array.isArray(item.secondaryBarcodes)) continue;
    const sec: SecondaryBarcodeMapping | undefined = item.secondaryBarcodes.find(
      (s) => s?.code && normalizeBarcodeForLookup(s.code) === upper
    );
    if (sec) {
      return {
        item,
        matchedBarcode: sec.code,
        matchedFormat: sec.format || detectBarcodeFormat(sec.code),
        packageUnitLabel: sec.packageUnitLabel || item.unit,
        conversionFactor: Number(sec.conversionFactor) > 0 ? Number(sec.conversionFactor) : 1,
        matchedVia: 'SECONDARY',
      };
    }
  }

  // 3. Internal item code match
  for (const item of eligibleItems) {
    if (item.internalItemCode && normalizeBarcodeForLookup(item.internalItemCode) === upper) {
      return {
        item,
        matchedBarcode: item.internalItemCode,
        matchedFormat: 'CODE128',
        packageUnitLabel: item.packageUnitLabel || item.unit,
        conversionFactor:
          Number(item.packageConversionFactor) > 0 ? Number(item.packageConversionFactor) : 1,
        matchedVia: 'INTERNAL_CODE',
      };
    }
  }

  // 4. Structured STOQO QR Payload (`STOQO:ITEM:<itemId>:<code?>`)
  if (upper.startsWith('STOQO:ITEM:')) {
    const parts = raw.split(':');
    const embeddedItemId = parts[2]?.trim();
    if (embeddedItemId) {
      const matchedItem = eligibleItems.find((it) => it.id === embeddedItemId);
      if (matchedItem) {
        return {
          item: matchedItem,
          matchedBarcode: raw,
          matchedFormat: 'QR',
          packageUnitLabel: matchedItem.packageUnitLabel || matchedItem.unit,
          conversionFactor:
            Number(matchedItem.packageConversionFactor) > 0
              ? Number(matchedItem.packageConversionFactor)
              : 1,
          matchedVia: 'QR_PAYLOAD',
        };
      }
    }
  }

  return null;
}

/**
 * Checks whether a scanned barcode duplicates another item's assigned barcode in the same restaurant.
 */
export function findBarcodeConflictItem(
  items: Item[],
  candidateBarcode: string,
  excludeItemId?: string
): Item | null {
  const upper = normalizeBarcodeForLookup(candidateBarcode);
  if (!upper) return null;
  for (const item of items) {
    if (excludeItemId && item.id === excludeItemId) continue;
    if (item.barcode && normalizeBarcodeForLookup(item.barcode) === upper) {
      return item;
    }
    if (Array.isArray(item.secondaryBarcodes)) {
      if (item.secondaryBarcodes.some((s) => s?.code && normalizeBarcodeForLookup(s.code) === upper)) {
        return item;
      }
    }
  }
  return null;
}

/**
 * Duplicate-scan cooldown tracker to stop mobile cameras from scanning the same barcode
 * multiple times within a short window during continuous scanning.
 */
export function shouldAcceptScanWithCooldown(
  lastScanMap: Map<string, number>,
  rawCode: string,
  nowMs: number = Date.now(),
  cooldownMs: number = 1400
): boolean {
  const key = normalizeBarcodeForLookup(rawCode);
  if (!key) return false;
  const lastTime = lastScanMap.get(key);
  if (lastTime !== undefined && nowMs - lastTime < cooldownMs) {
    return false;
  }
  lastScanMap.set(key, nowMs);
  return true;
}

export function mapZxingFormatToBarcodeFormat(zxingFormatName: string): BarcodeFormat {
  const name = String(zxingFormatName || '').toUpperCase();
  if (name.includes('EAN_13') || name === 'EAN13') return 'EAN13';
  if (name.includes('EAN_8') || name === 'EAN8') return 'EAN8';
  if (name.includes('UPC_A') || name === 'UPCA') return 'UPCA';
  if (name.includes('QR')) return 'QR';
  return 'CODE128';
}
