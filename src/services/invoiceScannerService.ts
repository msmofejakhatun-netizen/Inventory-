import { auth } from '../firebase/config';
import type { AiScannedInvoice } from '../utils/invoiceScannerUtils';

import { mergeExtractedInvoicePages } from '../utils/invoiceScannerUtils';

export type InvoiceScanMode = 'PURCHASE_INWARD' | 'PO_RECEIVE';

export type InvoiceScanPhase = 'PREPARING' | 'UPLOADING' | 'EXTRACTING' | 'DONE';

export type InvoicePageSource = 'TEXT' | 'IMAGE';

export type InvoicePageStatus = 'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED';

export interface InvoicePageJobState {
  pageIndex: number; // 0-based
  totalPages: number;
  source: InvoicePageSource;
  status: InvoicePageStatus;
  itemCount: number;
  error?: string;
  code?: string;
  durationMs?: number;
  model?: string;
  // Kept in memory only so failed pages can be retried instantly without re-uploading/re-rendering
  pageText?: string;
  imageBlob?: Blob;
  invoice?: AiScannedInvoice;
}

export interface InvoiceScanProgress {
  phase: InvoiceScanPhase;
  percent: number;
  uploadedBytes?: number;
  totalBytes?: number;
  chunkIndex?: number;
  totalChunks?: number;
  currentPage?: number; // 1-based
  completedPages?: number;
  totalPages?: number;
  extractedItemCount?: number;
  textPagesCount?: number;
  ocrPagesCount?: number;
  failedPageNumbers?: number[];
  pageStatuses?: Array<{
    pageIndex: number;
    source: InvoicePageSource;
    status: InvoicePageStatus;
    itemCount: number;
    error?: string;
    durationMs?: number;
  }>;
  elapsedMs?: number;
  statusText: string;
}

export interface InvoiceScanResult {
  invoice: AiScannedInvoice;
  model: string;
  totalPages?: number;
  textPagesCount?: number;
  ocrPagesCount?: number;
  elapsedMs?: number;
  partialFailure?: boolean;
  failedPageNumbers?: number[];
  pageJobs?: InvoicePageJobState[];
}

export interface PreparedInvoiceFile {
  originalFile: File;
  uploadFile: File;
  mimeType: 'application/pdf' | 'image/jpeg' | 'image/png' | 'image/webp';
  fileName: string;
  isPdf: boolean;
  previewUrl: string;
  originalSizeBytes: number;
  optimizedSizeBytes: number;
  wasCompressed: boolean;
  uploadStrategy: 'MULTIPART' | 'CHUNKED_BINARY';
}

export const MAX_INVOICE_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB final upload limit
export const MAX_RAW_IMAGE_INPUT_BYTES = 35 * 1024 * 1024; // 35 MB raw mobile camera photo before compression
export const DIRECT_MULTIPART_THRESHOLD_BYTES = Math.floor(2.5 * 1024 * 1024); // <= 2.5 MB direct multipart, > 2.5 MB chunked binary
export const INVOICE_CHUNK_SIZE_BYTES = Math.floor(1.5 * 1024 * 1024); // 1.5 MB per raw binary chunk

export function formatFileSizeHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function createAbortError(): Error {
  const err = new Error('Invoice scan was cancelled.');
  err.name = 'AbortError';
  return err;
}

function generateUploadId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `inv_${crypto.randomUUID().replace(/[^a-zA-Z0-9]/g, '').slice(0, 24)}`;
  }
  return `inv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

async function encodeCanvasSourceToJpegBlob(
  source: CanvasImageSource,
  targetW: number,
  targetH: number,
  quality: number
): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize image compressor.');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(source, 0, 0, targetW, targetH);

  try {
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Failed to compress invoice photo.'))),
        'image/jpeg',
        quality
      );
    });
  } finally {
    // Release backing store memory promptly on mobile browsers
    canvas.width = 0;
    canvas.height = 0;
  }
}

async function optimizeInvoiceImage(file: File): Promise<{
  blob: Blob;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  wasCompressed: boolean;
}> {
  const rawMime = String(file.type || '').toLowerCase().trim();
  const normalizedRawMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  const isHeicLike =
    normalizedRawMime === 'image/heic' ||
    normalizedRawMime === 'image/heif' ||
    /\.(heic|heif)$/i.test(file.name || '');

  let bitmap: ImageBitmap | null = null;
  let imgUrl: string | null = null;
  let drawSource: CanvasImageSource;
  let width = 0;
  let height = 0;

  try {
    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(file);
        drawSource = bitmap;
        width = bitmap.width;
        height = bitmap.height;
      } catch {
        bitmap = null;
      }
    }

    if (!bitmap) {
      imgUrl = URL.createObjectURL(file);
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () =>
          reject(
            new Error(
              isHeicLike
                ? 'This browser cannot decode HEIC/HEIF photos directly. Please switch your camera format to JPG or upload a JPG/PNG/PDF.'
                : 'Could not decode this image file. Please try JPG, PNG, or WEBP.'
            )
          );
        el.src = imgUrl;
      });

      if (typeof img.decode === 'function') {
        await img.decode().catch(() => {});
      }

      drawSource = img;
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
    }

    const alreadyCompact =
      width <= 2200 &&
      height <= 2200 &&
      file.size <= 900 * 1024 &&
      (normalizedRawMime === 'image/jpeg' ||
        normalizedRawMime === 'image/png' ||
        normalizedRawMime === 'image/webp');

    if (alreadyCompact) {
      return {
        blob: file,
        mimeType: normalizedRawMime as 'image/jpeg' | 'image/png' | 'image/webp',
        wasCompressed: false,
      };
    }

    // Progressive high-clarity compression keeps small HSN/GST print sharp for 50-100 item bills
    const compressionPasses: Array<{ maxDim: number; quality: number }> = [
      { maxDim: 2200, quality: 0.84 },
      { maxDim: 1800, quality: 0.78 },
      { maxDim: 1500, quality: 0.7 },
      { maxDim: 1200, quality: 0.62 },
    ];

    let bestBlob: Blob | null = null;
    for (const pass of compressionPasses) {
      const scale = Math.min(1, pass.maxDim / Math.max(width, height, 1));
      const targetW = Math.max(1, Math.round(width * scale));
      const targetH = Math.max(1, Math.round(height * scale));
      const candidate = await encodeCanvasSourceToJpegBlob(drawSource, targetW, targetH, pass.quality);
      bestBlob = candidate;
      if (candidate.size <= 1.5 * 1024 * 1024) {
        break;
      }
    }

    if (!bestBlob) {
      throw new Error('Failed to optimize invoice photo.');
    }

    // Keep original if it was already smaller & in a supported format
    if (
      bestBlob.size >= file.size &&
      file.size <= 2 * 1024 * 1024 &&
      (normalizedRawMime === 'image/jpeg' ||
        normalizedRawMime === 'image/png' ||
        normalizedRawMime === 'image/webp')
    ) {
      return {
        blob: file,
        mimeType: normalizedRawMime as 'image/jpeg' | 'image/png' | 'image/webp',
        wasCompressed: false,
      };
    }

    return {
      blob: bestBlob,
      mimeType: 'image/jpeg',
      wasCompressed: true,
    };
  } finally {
    if (bitmap && typeof bitmap.close === 'function') {
      bitmap.close();
    }
    if (imgUrl) {
      URL.revokeObjectURL(imgUrl);
    }
  }
}

export async function prepareInvoiceFileForAiScan(
  file: File,
  onProgress?: (progress: InvoiceScanProgress) => void
): Promise<PreparedInvoiceFile> {
  const nameLower = String(file.name || '').toLowerCase();
  const mimeLower = String(file.type || '').toLowerCase();
  const isPdf = mimeLower === 'application/pdf' || nameLower.endsWith('.pdf');

  onProgress?.({
    phase: 'PREPARING',
    percent: 15,
    totalBytes: file.size,
    statusText: isPdf
      ? `Validating PDF invoice (${formatFileSizeHuman(file.size)})...`
      : `Compressing & sharpening photo (${formatFileSizeHuman(file.size)})...`,
  });

  if (isPdf) {
    if (file.size <= 0) {
      throw new Error('Selected PDF invoice file is empty.');
    }
    if (file.size > MAX_INVOICE_UPLOAD_BYTES) {
      throw new Error(
        `PDF invoice is ${formatFileSizeHuman(file.size)}, which exceeds the 20 MB maximum upload limit. Please split or compress the PDF and try again.`
      );
    }

    const previewUrl = URL.createObjectURL(file);
    return {
      originalFile: file,
      uploadFile: file,
      mimeType: 'application/pdf',
      fileName: file.name || `invoice_${Date.now()}.pdf`,
      isPdf: true,
      previewUrl,
      originalSizeBytes: file.size,
      optimizedSizeBytes: file.size,
      wasCompressed: false,
      uploadStrategy: file.size > DIRECT_MULTIPART_THRESHOLD_BYTES ? 'CHUNKED_BINARY' : 'MULTIPART',
    };
  }

  const isImage =
    mimeLower.startsWith('image/') ||
    /\.(jpg|jpeg|png|webp|heic|heif)$/i.test(nameLower);

  if (!isImage) {
    throw new Error('Unsupported file type. Please choose a PDF invoice or a JPG, PNG, or WEBP photo.');
  }
  if (file.size <= 0) {
    throw new Error('Selected image file is empty.');
  }
  if (file.size > MAX_RAW_IMAGE_INPUT_BYTES) {
    throw new Error(
      `Photo is ${formatFileSizeHuman(file.size)}, which exceeds the 35 MB input limit. Please crop or choose a smaller photo.`
    );
  }

  const optimized = await optimizeInvoiceImage(file);
  if (optimized.blob.size > MAX_INVOICE_UPLOAD_BYTES) {
    throw new Error(
      `Optimized photo is still ${formatFileSizeHuman(optimized.blob.size)}, exceeding the 20 MB upload limit.`
    );
  }

  const uploadFile =
    optimized.blob instanceof File
      ? optimized.blob
      : new File(
          [optimized.blob],
          file.name ? file.name.replace(/\.[^.]+$/, '.jpg') : `invoice_${Date.now()}.jpg`,
          { type: optimized.mimeType }
        );
  const previewUrl = URL.createObjectURL(optimized.blob);

  return {
    originalFile: file,
    uploadFile,
    mimeType: optimized.mimeType,
    fileName: uploadFile.name,
    isPdf: false,
    previewUrl,
    originalSizeBytes: file.size,
    optimizedSizeBytes: uploadFile.size,
    wasCompressed: optimized.wasCompressed,
    uploadStrategy:
      uploadFile.size > DIRECT_MULTIPART_THRESHOLD_BYTES ? 'CHUNKED_BINARY' : 'MULTIPART',
  };
}

function extractNonJsonServerDetail(responseText: string): string {
  const raw = String(responseText || '').trim();
  if (!raw) return '';
  const withoutTags = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return withoutTags.slice(0, 160);
}

function parseServerResponseSafe(status: number, responseText: string): {
  data: any;
  errorMessage: string | null;
  code?: string;
} {
  let data: any = null;
  try {
    data = responseText ? JSON.parse(responseText) : null;
  } catch {
    data = null;
  }

  if (status === 413) {
    return {
      data,
      code: data?.code || 'FILE_TOO_LARGE',
      errorMessage:
        data?.error ||
        'Invoice file exceeds the maximum upload limit (20 MB). Please compress or split the document and retry.',
    };
  }

  if (status >= 200 && status < 300 && data?.ok) {
    return { data, errorMessage: null };
  }

  const nonJsonDetail = !data?.error ? extractNonJsonServerDetail(responseText) : '';
  const isInvocationCrash =
    String(responseText || '').includes('FUNCTION_INVOCATION_FAILED') ||
    String(data?.error || '').includes('FUNCTION_INVOCATION_FAILED');
  const fallback5xx = isInvocationCrash
    ? 'The invoice scanner backend function crashed during execution (FUNCTION_INVOCATION_FAILED). Please ensure the latest server build is deployed, then tap Retry Scan.'
    : nonJsonDetail
    ? `Server returned HTTP ${status}: ${nonJsonDetail}. Please retry or enter manually.`
    : status === 504 || status === 502
    ? `Invoice extraction gateway timed out (HTTP ${status}). Your file is still attached — please tap Retry Scan.`
    : `The server returned HTTP ${status} while processing this invoice. Please retry or enter manually.`;

  return {
    data,
    code:
      data?.code ||
      (isInvocationCrash
        ? 'SERVERLESS_CRASH'
        : status === 504 || status === 502
        ? 'AI_TIMEOUT'
        : undefined),
    errorMessage:
      data?.error ||
      (status >= 500
        ? fallback5xx
        : nonJsonDetail || 'Could not extract invoice data automatically. Please review or enter manually.'),
  };
}

function sendXhrRequest(params: {
  url: string;
  headers: Record<string, string>;
  body: Document | XMLHttpRequestBodyInit;
  timeoutMs?: number;
  signal?: AbortSignal;
  onUploadProgress?: (loaded: number, total: number) => void;
  onUploadComplete?: () => void;
}): Promise<{ status: number; responseText: string }> {
  return new Promise((resolve, reject) => {
    if (params.signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('POST', params.url, true);
    xhr.timeout = params.timeoutMs ?? 180_000;

    Object.entries(params.headers).forEach(([key, value]) => {
      xhr.setRequestHeader(key, value);
    });

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        // ignore
      }
      reject(createAbortError());
    };

    params.signal?.addEventListener('abort', onAbort, { once: true });

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        params.onUploadProgress?.(ev.loaded, ev.total);
      }
    };

    xhr.upload.onload = () => {
      params.onUploadComplete?.();
    };

    xhr.onload = () => {
      params.signal?.removeEventListener('abort', onAbort);
      resolve({ status: xhr.status, responseText: xhr.responseText || '' });
    };

    xhr.onerror = () => {
      params.signal?.removeEventListener('abort', onAbort);
      reject(new Error('Network error while uploading invoice. Please check your connection and retry.'));
    };

    xhr.ontimeout = () => {
      params.signal?.removeEventListener('abort', onAbort);
      reject(new Error('Invoice upload timed out. Please retry on a stable connection or try a smaller file.'));
    };

    xhr.onabort = () => {
      params.signal?.removeEventListener('abort', onAbort);
      reject(createAbortError());
    };

    xhr.send(params.body);
  });
}

async function uploadInvoiceViaMultipart(params: {
  token: string;
  restaurantId: string;
  prepared: PreparedInvoiceFile;
  mode: InvoiceScanMode;
  expectedVendorName?: string;
  poNumber?: string;
  signal?: AbortSignal;
  onProgress?: (progress: InvoiceScanProgress) => void;
}): Promise<{ invoice: AiScannedInvoice; model: string }> {
  const formData = new FormData();
  formData.append('restaurantId', params.restaurantId);
  formData.append('mode', params.mode);
  formData.append('fileName', params.prepared.fileName);
  formData.append('mimeType', params.prepared.mimeType);
  if (params.expectedVendorName) {
    formData.append('expectedVendorName', params.expectedVendorName);
  }
  if (params.poNumber) {
    formData.append('poNumber', params.poNumber);
  }
  formData.append('file', params.prepared.uploadFile, params.prepared.fileName);

  const totalBytes = params.prepared.optimizedSizeBytes;
  const maxAttempts = 2;
  let lastErr: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (params.signal?.aborted) {
      throw createAbortError();
    }

    params.onProgress?.({
      phase: 'UPLOADING',
      percent: 5,
      uploadedBytes: 0,
      totalBytes,
      statusText:
        attempt > 1
          ? `Retrying invoice upload (attempt ${attempt} of ${maxAttempts})...`
          : `Uploading invoice (${formatFileSizeHuman(totalBytes)})...`,
    });

    try {
      const { status, responseText } = await sendXhrRequest({
        url: '/api/procurement/scan-invoice',
        headers: {
          Authorization: `Bearer ${params.token}`,
        },
        body: formData,
        timeoutMs: 180_000,
        signal: params.signal,
        onUploadProgress: (loaded, total) => {
          const ratio = total > 0 ? Math.min(1, loaded / total) : 0;
          const pct = Math.max(5, Math.min(42, Math.round(ratio * 42)));
          params.onProgress?.({
            phase: 'UPLOADING',
            percent: pct,
            uploadedBytes: Math.min(totalBytes, loaded),
            totalBytes,
            statusText: `Uploading invoice (${formatFileSizeHuman(Math.min(totalBytes, loaded))} / ${formatFileSizeHuman(totalBytes)})...`,
          });
        },
        onUploadComplete: () => {
          params.onProgress?.({
            phase: 'EXTRACTING',
            percent: 48,
            uploadedBytes: totalBytes,
            totalBytes,
            statusText: 'Upload complete — reading line items, HSN codes & GST rates...',
          });
        },
      });

      const parsed = parseServerResponseSafe(status, responseText);
      if (parsed.errorMessage || !parsed.data?.invoice) {
        const err = new Error(
          parsed.errorMessage || 'Could not extract invoice data automatically.'
        ) as Error & { code?: string; status?: number };
        err.code = parsed.code;
        err.status = status;

        const isRetryableServer =
          status === 502 || status === 503 || status === 504 || parsed.code === 'AI_TIMEOUT' || parsed.code === 'AI_TEMPORARY_ERROR';
        if (isRetryableServer && parsed.code !== 'AI_KEY_MISSING' && attempt < maxAttempts) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 900 * attempt));
          continue;
        }
        throw err;
      }

      return {
        invoice: parsed.data.invoice as AiScannedInvoice,
        model: String(parsed.data.model || 'gemini-3.5-flash-lite'),
      };
    } catch (err: any) {
      if (
        err?.name === 'AbortError' ||
        params.signal?.aborted ||
        err?.status === 400 ||
        err?.status === 401 ||
        err?.status === 402 ||
        err?.status === 403 ||
        err?.status === 413 ||
        err?.status === 422 ||
        err?.code === 'AI_KEY_MISSING' ||
        err?.code === 'AI_CREDITS_DEPLETED' ||
        err?.code === 'AI_KEY_INVALID'
      ) {
        throw err;
      }
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 900 * attempt));
        continue;
      }
      throw err;
    }
  }

  throw lastErr || new Error('Could not extract invoice data automatically.');
}

async function uploadInvoiceViaChunks(params: {
  token: string;
  restaurantId: string;
  prepared: PreparedInvoiceFile;
  mode: InvoiceScanMode;
  expectedVendorName?: string;
  poNumber?: string;
  signal?: AbortSignal;
  onProgress?: (progress: InvoiceScanProgress) => void;
}): Promise<{ invoice: AiScannedInvoice; model: string }> {
  const file = params.prepared.uploadFile;
  const totalBytes = file.size;
  const totalChunks = Math.max(1, Math.ceil(totalBytes / INVOICE_CHUNK_SIZE_BYTES));
  const uploadId = generateUploadId();

  let uploadedBeforeChunk = 0;

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
    if (params.signal?.aborted) {
      throw createAbortError();
    }

    const start = chunkIndex * INVOICE_CHUNK_SIZE_BYTES;
    const end = Math.min(totalBytes, start + INVOICE_CHUNK_SIZE_BYTES);
    const chunkBlob = file.slice(start, end, 'application/octet-stream');

    let attempt = 0;
    const maxAttempts = 3;
    while (attempt < maxAttempts) {
      attempt += 1;
      try {
        const { status, responseText } = await sendXhrRequest({
          url: '/api/procurement/scan-invoice-chunk',
          headers: {
            Authorization: `Bearer ${params.token}`,
            'Content-Type': 'application/octet-stream',
            'X-Restaurant-Id': params.restaurantId,
            'X-Upload-Id': uploadId,
            'X-Chunk-Index': String(chunkIndex),
            'X-Total-Chunks': String(totalChunks),
            'X-Mime-Type': params.prepared.mimeType,
            'X-File-Name': encodeURIComponent(params.prepared.fileName),
          },
          body: chunkBlob,
          timeoutMs: 90_000,
          signal: params.signal,
          onUploadProgress: (loaded) => {
            const totalLoaded = Math.min(totalBytes, uploadedBeforeChunk + loaded);
            const pct = Math.max(4, Math.min(42, Math.round((totalLoaded / totalBytes) * 42)));
            params.onProgress?.({
              phase: 'UPLOADING',
              percent: pct,
              uploadedBytes: totalLoaded,
              totalBytes,
              chunkIndex: chunkIndex + 1,
              totalChunks,
              statusText: `Uploading part ${chunkIndex + 1} of ${totalChunks} (${formatFileSizeHuman(totalLoaded)} / ${formatFileSizeHuman(totalBytes)})`,
            });
          },
        });

        const parsed = parseServerResponseSafe(status, responseText);
        if (parsed.errorMessage) {
          const err = new Error(parsed.errorMessage) as Error & { code?: string; status?: number };
          err.code = parsed.code;
          err.status = status;
          throw err;
        }
        break;
      } catch (err: any) {
        if (err?.name === 'AbortError' || err?.status === 413 || err?.status === 403 || err?.status === 401 || err?.status === 400) {
          throw err;
        }
        if (attempt >= maxAttempts) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }

    uploadedBeforeChunk = end;
  }

  params.onProgress?.({
    phase: 'EXTRACTING',
    percent: 48,
    uploadedBytes: totalBytes,
    totalBytes,
    chunkIndex: totalChunks,
    totalChunks,
    statusText: 'All parts uploaded — reading pages, HSN codes & GST rates...',
  });

  const completeAttempts = 2;
  let lastCompleteErr: Error | null = null;
  for (let attempt = 1; attempt <= completeAttempts; attempt += 1) {
    if (params.signal?.aborted) {
      throw createAbortError();
    }

    const timeoutController = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, 160_000);

    const onCallerAbort = () => timeoutController.abort();
    params.signal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      const completeRes = await fetch('/api/procurement/scan-invoice-complete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${params.token}`,
        },
        signal: timeoutController.signal,
        body: JSON.stringify({
          restaurantId: params.restaurantId,
          uploadId,
          mode: params.mode,
          expectedVendorName: params.expectedVendorName,
          poNumber: params.poNumber,
        }),
      });

      const rawText = await completeRes.text().catch(() => '');
      const parsed = parseServerResponseSafe(completeRes.status, rawText);
      if (parsed.errorMessage || !parsed.data?.invoice) {
        const err = new Error(
          parsed.errorMessage || 'Could not extract invoice data automatically.'
        ) as Error & { code?: string; status?: number };
        err.code = parsed.code;
        err.status = completeRes.status;

        const isRetryableComplete =
          completeRes.status === 502 ||
          completeRes.status === 503 ||
          completeRes.status === 504 ||
          parsed.code === 'AI_TIMEOUT' ||
          parsed.code === 'AI_TEMPORARY_ERROR';
        if (isRetryableComplete && attempt < completeAttempts) {
          lastCompleteErr = err;
          await new Promise((r) => setTimeout(r, 900 * attempt));
          continue;
        }
        throw err;
      }

      return {
        invoice: parsed.data.invoice as AiScannedInvoice,
        model: String(parsed.data.model || 'gemini-3.5-flash-lite'),
      };
    } catch (err: any) {
      if (params.signal?.aborted) {
        throw createAbortError();
      }
      if (timedOut) {
        const timeoutErr = new Error(
          'Invoice extraction timed out while reading the uploaded document. Your file is still attached — please tap Retry Scan.'
        ) as Error & { code?: string; status?: number };
        timeoutErr.code = 'AI_TIMEOUT';
        timeoutErr.status = 504;
        lastCompleteErr = timeoutErr;
        if (attempt < completeAttempts) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        throw timeoutErr;
      }
      lastCompleteErr = err;
      const status = Number(err?.status || 0);
      if (
        attempt < completeAttempts &&
        (status === 502 || status === 503 || status === 504 || err?.name === 'TypeError')
      ) {
        await new Promise((r) => setTimeout(r, 900 * attempt));
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
      params.signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  throw lastCompleteErr || new Error('Could not extract invoice data automatically.');
}

let cachedPdfjsModule: Promise<any> | null = null;

async function loadPdfjs(): Promise<any> {
  if (!cachedPdfjsModule) {
    cachedPdfjsModule = Promise.all([
      import('pdfjs-dist'),
      import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ]).then(([pdfjsLib, workerModule]) => {
      const workerSrc = (workerModule as any)?.default || workerModule;
      if (pdfjsLib.GlobalWorkerOptions && workerSrc) {
        pdfjsLib.GlobalWorkerOptions.workerSrc = workerSrc;
      }
      return pdfjsLib;
    });
  }
  return cachedPdfjsModule;
}

/**
 * Reconstructs structured invoice lines from PDF.js text items so table columns
 * (Item | HSN | Qty | Unit | Rate | Disc | GST% | Amount) remain aligned for AI extraction.
 */
function buildStructuredTextFromPdfItems(items: any[]): string {
  const positioned: Array<{ str: string; x: number; y: number; w: number }> = [];
  for (const raw of items || []) {
    const str = String(raw?.str || '').replace(/\s+/g, ' ').trim();
    if (!str) continue;
    const transform = Array.isArray(raw?.transform) ? raw.transform : [1, 0, 0, 1, 0, 0];
    const x = Number(transform[4] || 0);
    const y = Number(transform[5] || 0);
    const w = Number(raw?.width || 0);
    positioned.push({ str, x, y, w });
  }
  if (positioned.length === 0) return '';

  // Sort top-to-bottom (descending PDF Y), then left-to-right (ascending X)
  positioned.sort((a, b) => {
    if (Math.abs(a.y - b.y) > 4.5) return b.y - a.y;
    return a.x - b.x;
  });

  const rows: Array<Array<{ str: string; x: number; w: number }>> = [];
  let currentRow: Array<{ str: string; x: number; w: number }> = [];
  let currentY = positioned[0].y;

  for (const item of positioned) {
    if (Math.abs(item.y - currentY) > 4.5) {
      if (currentRow.length > 0) rows.push(currentRow);
      currentRow = [{ str: item.str, x: item.x, w: item.w }];
      currentY = item.y;
    } else {
      currentRow.push({ str: item.str, x: item.x, w: item.w });
    }
  }
  if (currentRow.length > 0) rows.push(currentRow);

  return rows
    .map((row) => {
      row.sort((a, b) => a.x - b.x);
      let line = '';
      let prevEnd = -1;
      for (const cell of row) {
        if (prevEnd >= 0) {
          const gap = cell.x - prevEnd;
          line += gap > 14 ? ' | ' : ' ';
        }
        line += cell.str;
        prevEnd = cell.x + cell.w;
      }
      return line.trim();
    })
    .filter(Boolean)
    .join('\n');
}

function isEmbeddedPageTextUsable(text: string): boolean {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length < 45) return false;
  const digitCount = (cleaned.match(/\d/g) || []).length;
  const alphaCount = (cleaned.match(/[a-zA-Z]/g) || []).length;
  // Require both readable words and numeric amounts/codes so cover watermarks fall back to OCR
  return alphaCount >= 18 && digitCount >= 3;
}

const MAX_FAST_PDF_PAGES = 20;

async function preparePdfPageJobs(params: {
  file: File;
  signal?: AbortSignal;
  onProgress?: (progress: InvoiceScanProgress) => void;
}): Promise<InvoicePageJobState[] | null> {
  try {
    const pdfjsLib = await loadPdfjs();
    const arrayBuffer = await params.file.arrayBuffer();
    if (params.signal?.aborted) throw createAbortError();

    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(arrayBuffer),
      useSystemFonts: true,
      disableFontFace: true,
    });
    const pdfDoc = await loadingTask.promise;
    const totalPages = Number(pdfDoc?.numPages || 0);

    if (totalPages < 1 || totalPages > MAX_FAST_PDF_PAGES) {
      await pdfDoc?.destroy?.();
      return null;
    }

    const jobs: InvoicePageJobState[] = [];
    let textCount = 0;
    let ocrCount = 0;

    for (let p = 1; p <= totalPages; p += 1) {
      if (params.signal?.aborted) {
        await pdfDoc?.destroy?.();
        throw createAbortError();
      }

      const prepPct = Math.max(4, Math.min(20, Math.round((p / totalPages) * 18) + 2));
      params.onProgress?.({
        phase: 'PREPARING',
        percent: prepPct,
        currentPage: p,
        completedPages: 0,
        totalPages,
        textPagesCount: textCount,
        ocrPagesCount: ocrCount,
        statusText: `Inspecting page ${p} of ${totalPages}...`,
      });

      const page = await pdfDoc.getPage(p);
      let extractedText = '';
      try {
        const textContent = await page.getTextContent();
        extractedText = buildStructuredTextFromPdfItems(textContent?.items || []);
      } catch {
        extractedText = '';
      }

      if (isEmbeddedPageTextUsable(extractedText)) {
        textCount += 1;
        jobs.push({
          pageIndex: p - 1,
          totalPages,
          source: 'TEXT',
          status: 'PENDING',
          itemCount: 0,
          pageText: extractedText,
        });
      } else {
        // Scanned / image-based page: render only this page at crisp OCR resolution
        const baseViewport = page.getViewport({ scale: 1 });
        const maxDim = Math.max(baseViewport.width, baseViewport.height, 1);
        const targetMaxPx = 1550;
        const scale = Math.min(2.2, Math.max(1.0, targetMaxPx / maxDim));
        const viewport = page.getViewport({ scale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          throw new Error('Could not initialize PDF page renderer.');
        }
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({ canvasContext: ctx, viewport }).promise;
        const jpegBlob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error(`Failed to render page ${p}.`))),
            'image/jpeg',
            0.78
          );
        });
        canvas.width = 0;
        canvas.height = 0;

        ocrCount += 1;
        jobs.push({
          pageIndex: p - 1,
          totalPages,
          source: 'IMAGE',
          status: 'PENDING',
          itemCount: 0,
          imageBlob: jpegBlob,
        });
      }

      try {
        page.cleanup?.();
      } catch {
        // ignore cleanup errors
      }
    }

    await pdfDoc?.destroy?.();
    return jobs;
  } catch (err: any) {
    if (err?.name === 'AbortError') throw err;
    console.warn('PDF.js client page preprocessing skipped; falling back to direct PDF upload:', err);
    return null;
  }
}

async function callScanInvoicePageEndpoint(params: {
  token: string;
  restaurantId: string;
  job: InvoicePageJobState;
  fileName: string;
  mode: InvoiceScanMode;
  expectedVendorName?: string;
  poNumber?: string;
  signal?: AbortSignal;
}): Promise<{ invoice: AiScannedInvoice; model: string; durationMs: number }> {
  const t0 = Date.now();
  const maxAttempts = 2;
  let lastErr: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (params.signal?.aborted) throw createAbortError();

    const timeoutController = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      timeoutController.abort();
    }, params.job.source === 'TEXT' ? 32_000 : 42_000);

    const onCallerAbort = () => timeoutController.abort();
    params.signal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      let res: Response;
      if (params.job.source === 'TEXT' && params.job.pageText) {
        res = await fetch('/api/procurement/scan-invoice-page', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${params.token}`,
          },
          signal: timeoutController.signal,
          body: JSON.stringify({
            restaurantId: params.restaurantId,
            fileName: params.fileName,
            mode: params.mode,
            expectedVendorName: params.expectedVendorName || '',
            poNumber: params.poNumber || '',
            pageIndex: params.job.pageIndex,
            totalPages: params.job.totalPages,
            pageText: params.job.pageText,
          }),
        });
      } else if (params.job.imageBlob) {
        res = await fetch('/api/procurement/scan-invoice-page', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            Authorization: `Bearer ${params.token}`,
            'X-Restaurant-Id': params.restaurantId,
            'X-Mime-Type': params.job.imageBlob.type || 'image/jpeg',
            'X-File-Name': encodeURIComponent(`${params.fileName}-p${params.job.pageIndex + 1}.jpg`),
            'X-Scan-Mode': params.mode,
            'X-Expected-Vendor': encodeURIComponent(params.expectedVendorName || ''),
            'X-Po-Number': encodeURIComponent(params.poNumber || ''),
            'X-Page-Index': String(params.job.pageIndex),
            'X-Total-Pages': String(params.job.totalPages),
          },
          signal: timeoutController.signal,
          body: params.job.imageBlob,
        });
      } else {
        throw new Error(`Page ${params.job.pageIndex + 1} has no text or image content.`);
      }

      const rawText = await res.text().catch(() => '');
      const parsed = parseServerResponseSafe(res.status, rawText);
      if (parsed.errorMessage || !parsed.data?.invoice) {
        const err = new Error(
          parsed.errorMessage || `Could not read page ${params.job.pageIndex + 1}.`
        ) as Error & { code?: string; status?: number };
        err.code = parsed.code;
        err.status = res.status;

        const nonRetryable =
          res.status === 400 ||
          res.status === 401 ||
          res.status === 402 ||
          res.status === 403 ||
          parsed.code === 'AI_KEY_MISSING' ||
          parsed.code === 'AI_CREDITS_DEPLETED' ||
          parsed.code === 'AI_KEY_INVALID';

        if (!nonRetryable && attempt < maxAttempts) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 450 * attempt));
          continue;
        }
        throw err;
      }

      return {
        invoice: parsed.data.invoice as AiScannedInvoice,
        model: String(parsed.data.model || 'gemini-3.5-flash-lite'),
        durationMs: Date.now() - t0,
      };
    } catch (err: any) {
      if (params.signal?.aborted) throw createAbortError();
      const nonRetryable =
        err?.status === 400 ||
        err?.status === 401 ||
        err?.status === 402 ||
        err?.status === 403 ||
        err?.code === 'AI_KEY_MISSING' ||
        err?.code === 'AI_CREDITS_DEPLETED' ||
        err?.code === 'AI_KEY_INVALID';
      if (timedOut) {
        const tErr = new Error(
          `Page ${params.job.pageIndex + 1} timed out while extracting. You can retry just this page.`
        ) as Error & { code?: string; status?: number };
        tErr.code = 'AI_TIMEOUT';
        tErr.status = 504;
        lastErr = tErr;
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        throw tErr;
      }
      if (nonRetryable || attempt >= maxAttempts) {
        throw err;
      }
      lastErr = err;
      await new Promise((r) => setTimeout(r, 450 * attempt));
    } finally {
      clearTimeout(timeoutId);
      params.signal?.removeEventListener('abort', onCallerAbort);
    }
  }

  throw lastErr || new Error(`Failed to extract page ${params.job.pageIndex + 1}.`);
}

function buildPublicPageStatuses(jobs: InvoicePageJobState[]) {
  return jobs.map((j) => ({
    pageIndex: j.pageIndex,
    source: j.source,
    status: j.status,
    itemCount: j.itemCount,
    error: j.error,
    durationMs: j.durationMs,
  }));
}

async function runInvoicePageJobsInParallel(params: {
  token: string;
  restaurantId: string;
  jobs: InvoicePageJobState[];
  targetIndices: number[];
  fileName: string;
  mode: InvoiceScanMode;
  expectedVendorName?: string;
  poNumber?: string;
  signal?: AbortSignal;
  startTimeMs: number;
  onProgress?: (progress: InvoiceScanProgress) => void;
  onPartialInvoice?: (partialInvoice: AiScannedInvoice, jobs: InvoicePageJobState[]) => void;
}): Promise<InvoiceScanResult> {
  const totalPages = params.jobs.length;
  const textPagesCount = params.jobs.filter((j) => j.source === 'TEXT').length;
  const ocrPagesCount = params.jobs.filter((j) => j.source === 'IMAGE').length;
  const concurrency = ocrPagesCount > 0 ? 3 : 4;

  let nextCursor = 0;
  let lastModel = 'gemini-3.5-flash-lite';

  const emitProgress = (statusText: string, forceDone = false) => {
    const completedPages = params.jobs.filter((j) => j.status === 'DONE').length;
    const failedPages = params.jobs.filter((j) => j.status === 'FAILED');
    const processingPages = params.jobs.filter((j) => j.status === 'PROCESSING');
    const doneOrFailed = completedPages + failedPages.length;
    const extractedItemCount = params.jobs.reduce((s, j) => s + j.itemCount, 0);
    const activePageNum =
      processingPages.length > 0
        ? processingPages[0].pageIndex + 1
        : Math.min(totalPages, doneOrFailed + 1);

    // Strictly cap below 100% until ALL pages are done!
    const rawPct =
      totalPages > 0 ? Math.round(22 + (doneOrFailed / totalPages) * 76) : 50;
    const percent = forceDone ? 100 : Math.max(22, Math.min(98, rawPct));

    params.onProgress?.({
      phase: forceDone ? 'DONE' : 'EXTRACTING',
      percent,
      currentPage: activePageNum,
      completedPages,
      totalPages,
      extractedItemCount,
      textPagesCount,
      ocrPagesCount,
      failedPageNumbers: failedPages.map((j) => j.pageIndex + 1),
      pageStatuses: buildPublicPageStatuses(params.jobs),
      elapsedMs: Date.now() - params.startTimeMs,
      statusText,
    });
  };

  // Emit initial extraction state
  const modeSummary =
    ocrPagesCount === 0
      ? 'direct PDF text'
      : textPagesCount === 0
        ? 'OCR scan'
        : `${textPagesCount} text + ${ocrPagesCount} OCR`;
  emitProgress(
    `Reading ${totalPages} ${totalPages === 1 ? 'page' : 'pages'} (${modeSummary})...`
  );

  // Heartbeat timer keeps elapsed time live without falsely advancing progress to 100%
  const heartbeat = setInterval(() => {
    if (params.signal?.aborted) return;
    const done = params.jobs.filter((j) => j.status === 'DONE').length;
    const active = params.jobs.filter((j) => j.status === 'PROCESSING');
    const totalItems = params.jobs.reduce((s, j) => s + j.itemCount, 0);
    const activeLabel =
      active.length > 1
        ? `pages ${active.map((a) => a.pageIndex + 1).join(', ')}`
        : active.length === 1
          ? `page ${active[0].pageIndex + 1}`
          : `page ${Math.min(totalPages, done + 1)}`;
    emitProgress(
      `Reading ${activeLabel} of ${totalPages}${totalItems > 0 ? ` · ${totalItems} items found so far` : ''}...`
    );
  }, 1200);

  const worker = async () => {
    while (true) {
      if (params.signal?.aborted) throw createAbortError();
      const cursor = nextCursor;
      nextCursor += 1;
      if (cursor >= params.targetIndices.length) return;

      const idx = params.targetIndices[cursor];
      const job = params.jobs[idx];
      if (!job) continue;

      job.status = 'PROCESSING';
      job.error = undefined;
      job.code = undefined;

      emitProgress(
        `Reading page ${job.pageIndex + 1} of ${totalPages} (${job.source === 'TEXT' ? 'direct text' : 'OCR'})...`
      );

      try {
        const res = await callScanInvoicePageEndpoint({
          token: params.token,
          restaurantId: params.restaurantId,
          job,
          fileName: params.fileName,
          mode: params.mode,
          expectedVendorName: params.expectedVendorName,
          poNumber: params.poNumber,
          signal: params.signal,
        });

        job.status = 'DONE';
        job.invoice = res.invoice;
        job.itemCount = res.invoice.items.length;
        job.durationMs = res.durationMs;
        job.model = res.model;
        lastModel = res.model;

        const completedPages = params.jobs
          .filter((j) => j.status === 'DONE' && j.invoice)
          .map((j) => ({ pageIndex: j.pageIndex, invoice: j.invoice! }));
        const mergedSoFar = mergeExtractedInvoicePages(completedPages, totalPages);
        params.onPartialInvoice?.(mergedSoFar, params.jobs);

        emitProgress(
          `Finished page ${job.pageIndex + 1} of ${totalPages} · ${mergedSoFar.items.length} items extracted`
        );
      } catch (err: any) {
        if (err?.name === 'AbortError' || params.signal?.aborted) {
          throw createAbortError();
        }
        job.status = 'FAILED';
        job.error = err?.message || `Failed to read page ${job.pageIndex + 1}.`;
        job.code = err?.code;
        emitProgress(
          `Page ${job.pageIndex + 1} failed — continuing remaining pages...`
        );
      }
    }
  };

  try {
    const workerCount = Math.max(1, Math.min(concurrency, params.targetIndices.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } finally {
    clearInterval(heartbeat);
  }

  const succeeded = params.jobs.filter((j) => j.status === 'DONE' && j.invoice);
  const failed = params.jobs.filter((j) => j.status === 'FAILED');

  if (succeeded.length === 0) {
    const firstFail = failed[0];
    const err = new Error(
      firstFail?.error || 'Could not extract any pages from this invoice. Please retry.'
    ) as Error & { code?: string };
    err.code = firstFail?.code || 'AI_EXTRACTION_FAILED';
    throw err;
  }

  const mergedInvoice = mergeExtractedInvoicePages(
    succeeded.map((j) => ({ pageIndex: j.pageIndex, invoice: j.invoice! })),
    totalPages
  );

  const partialFailure = failed.length > 0;
  const elapsedMs = Date.now() - params.startTimeMs;

  if (!partialFailure) {
    emitProgress(
      `Extracted ${mergedInvoice.items.length} items from ${totalPages} ${totalPages === 1 ? 'page' : 'pages'} in ${(elapsedMs / 1000).toFixed(1)}s`,
      true
    );
  } else {
    emitProgress(
      `Extracted ${mergedInvoice.items.length} items (${failed.length} ${failed.length === 1 ? 'page' : 'pages'} need retry)`,
      false
    );
  }

  return {
    invoice: mergedInvoice,
    model: lastModel,
    totalPages,
    textPagesCount,
    ocrPagesCount,
    elapsedMs,
    partialFailure,
    failedPageNumbers: failed.map((j) => j.pageIndex + 1),
    pageJobs: params.jobs,
  };
}

export async function retryFailedInvoicePages(params: {
  restaurantId: string;
  prepared: PreparedInvoiceFile;
  pageJobs: InvoicePageJobState[];
  mode: InvoiceScanMode;
  expectedVendorName?: string;
  poNumber?: string;
  signal?: AbortSignal;
  onProgress?: (progress: InvoiceScanProgress) => void;
  onPartialInvoice?: (partialInvoice: AiScannedInvoice, jobs: InvoicePageJobState[]) => void;
}): Promise<InvoiceScanResult> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('You must be signed in to scan invoices.');
  }
  const token = await user.getIdToken();

  const failedIndices = params.pageJobs
    .filter((j) => j.status === 'FAILED')
    .map((j) => j.pageIndex);

  if (failedIndices.length === 0) {
    const succeeded = params.pageJobs
      .filter((j) => j.status === 'DONE' && j.invoice)
      .map((j) => ({ pageIndex: j.pageIndex, invoice: j.invoice! }));
    const merged = mergeExtractedInvoicePages(succeeded, params.pageJobs.length);
    return {
      invoice: merged,
      model: 'gemini-3.5-flash-lite',
      totalPages: params.pageJobs.length,
      partialFailure: false,
      failedPageNumbers: [],
      pageJobs: params.pageJobs,
    };
  }

  return runInvoicePageJobsInParallel({
    token,
    restaurantId: params.restaurantId,
    jobs: params.pageJobs,
    targetIndices: failedIndices,
    fileName: params.prepared.fileName,
    mode: params.mode,
    expectedVendorName: params.expectedVendorName,
    poNumber: params.poNumber,
    signal: params.signal,
    startTimeMs: Date.now(),
    onProgress: params.onProgress,
    onPartialInvoice: params.onPartialInvoice,
  });
}

export async function scanPurchaseInvoiceWithAi(params: {
  restaurantId: string;
  prepared: PreparedInvoiceFile;
  mode: InvoiceScanMode;
  expectedVendorName?: string;
  poNumber?: string;
  signal?: AbortSignal;
  onProgress?: (progress: InvoiceScanProgress) => void;
  onPartialInvoice?: (partialInvoice: AiScannedInvoice, jobs: InvoicePageJobState[]) => void;
}): Promise<InvoiceScanResult> {
  const startTimeMs = Date.now();
  const user = auth.currentUser;
  if (!user) {
    throw new Error('You must be signed in to scan invoices.');
  }
  const token = await user.getIdToken();

  // FAST PATH for PDFs: Extract embedded text per page directly & only render scanned pages to JPEG,
  // then process pages in parallel with real-time progress and per-page retry support.
  if (params.prepared.isPdf) {
    const jobs = await preparePdfPageJobs({
      file: params.prepared.originalFile,
      signal: params.signal,
      onProgress: params.onProgress,
    });
    if (jobs && jobs.length > 0) {
      return runInvoicePageJobsInParallel({
        token,
        restaurantId: params.restaurantId,
        jobs,
        targetIndices: jobs.map((j) => j.pageIndex),
        fileName: params.prepared.fileName,
        mode: params.mode,
        expectedVendorName: params.expectedVendorName,
        poNumber: params.poNumber,
        signal: params.signal,
        startTimeMs,
        onProgress: params.onProgress,
        onPartialInvoice: params.onPartialInvoice,
      });
    }
  }

  // Image uploads (camera/gallery) or exotic PDF fallback: show honest extracting progress below 100%
  let progressTicker: ReturnType<typeof setInterval> | null = null;
  let lastPercent = 48;
  const wrappedOnProgress = (p: InvoiceScanProgress) => {
    lastPercent = p.percent;
    params.onProgress?.({
      ...p,
      totalPages: 1,
      currentPage: 1,
      completedPages: p.phase === 'DONE' ? 1 : 0,
      elapsedMs: Date.now() - startTimeMs,
    });
    if (p.phase === 'EXTRACTING' && !progressTicker) {
      const extractStarted = Date.now();
      progressTicker = setInterval(() => {
        if (params.signal?.aborted) return;
        const sec = (Date.now() - extractStarted) / 1000;
        const nextPct = Math.min(94, Math.max(lastPercent, Math.round(50 + 44 * (1 - Math.exp(-sec / 5)))));
        lastPercent = nextPct;
        params.onProgress?.({
          phase: 'EXTRACTING',
          percent: nextPct,
          currentPage: 1,
          completedPages: 0,
          totalPages: 1,
          elapsedMs: Date.now() - startTimeMs,
          statusText: `Reading items, HSN codes & GST rates... (${Math.round(sec)}s)`,
        });
      }, 900);
    }
  };

  try {
    const res =
      params.prepared.uploadStrategy === 'CHUNKED_BINARY'
        ? await uploadInvoiceViaChunks({
            token,
            restaurantId: params.restaurantId,
            prepared: params.prepared,
            mode: params.mode,
            expectedVendorName: params.expectedVendorName,
            poNumber: params.poNumber,
            signal: params.signal,
            onProgress: wrappedOnProgress,
          })
        : await uploadInvoiceViaMultipart({
            token,
            restaurantId: params.restaurantId,
            prepared: params.prepared,
            mode: params.mode,
            expectedVendorName: params.expectedVendorName,
            poNumber: params.poNumber,
            signal: params.signal,
            onProgress: wrappedOnProgress,
          });

    const elapsedMs = Date.now() - startTimeMs;
    params.onProgress?.({
      phase: 'DONE',
      percent: 100,
      currentPage: 1,
      completedPages: 1,
      totalPages: res.invoice.pageCount || 1,
      extractedItemCount: res.invoice.items.length,
      elapsedMs,
      statusText: `Extracted ${res.invoice.items.length} items in ${(elapsedMs / 1000).toFixed(1)}s`,
    });

    return {
      ...res,
      totalPages: res.invoice.pageCount || 1,
      elapsedMs,
      partialFailure: false,
      failedPageNumbers: [],
    };
  } finally {
    if (progressTicker) clearInterval(progressTicker);
  }
}
