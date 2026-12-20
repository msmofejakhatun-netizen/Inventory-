import { auth } from '../firebase/config';
import type { AiScannedInvoice } from '../utils/invoiceScannerUtils';

export type InvoiceScanMode = 'PURCHASE_INWARD' | 'PO_RECEIVE';

export type InvoiceScanPhase = 'PREPARING' | 'UPLOADING' | 'EXTRACTING';

export interface InvoiceScanProgress {
  phase: InvoiceScanPhase;
  percent: number;
  uploadedBytes?: number;
  totalBytes?: number;
  chunkIndex?: number;
  totalChunks?: number;
  statusText: string;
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
          const pct = Math.max(5, Math.min(98, Math.round(ratio * 100)));
          params.onProgress?.({
            phase: 'UPLOADING',
            percent: pct,
            uploadedBytes: Math.min(totalBytes, loaded),
            totalBytes,
            statusText: `Uploading invoice (${pct}% · ${formatFileSizeHuman(Math.min(totalBytes, loaded))} / ${formatFileSizeHuman(totalBytes)})`,
          });
        },
        onUploadComplete: () => {
          params.onProgress?.({
            phase: 'EXTRACTING',
            percent: 100,
            uploadedBytes: totalBytes,
            totalBytes,
            statusText: 'Upload complete — AI is reading line items, HSN codes & GST rates...',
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
        model: String(parsed.data.model || 'gemini-helium'),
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
            const pct = Math.max(2, Math.min(99, Math.round((totalLoaded / totalBytes) * 100)));
            params.onProgress?.({
              phase: 'UPLOADING',
              percent: pct,
              uploadedBytes: totalLoaded,
              totalBytes,
              chunkIndex: chunkIndex + 1,
              totalChunks,
              statusText: `Uploading part ${chunkIndex + 1} of ${totalChunks} (${pct}% · ${formatFileSizeHuman(totalLoaded)} / ${formatFileSizeHuman(totalBytes)})`,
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
    percent: 100,
    uploadedBytes: totalBytes,
    totalBytes,
    chunkIndex: totalChunks,
    totalChunks,
    statusText: 'All parts uploaded — AI is reading pages, HSN codes & GST rates...',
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
        model: String(parsed.data.model || 'gemini-helium'),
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

export async function scanPurchaseInvoiceWithAi(params: {
  restaurantId: string;
  prepared: PreparedInvoiceFile;
  mode: InvoiceScanMode;
  expectedVendorName?: string;
  poNumber?: string;
  signal?: AbortSignal;
  onProgress?: (progress: InvoiceScanProgress) => void;
}): Promise<{ invoice: AiScannedInvoice; model: string }> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('You must be signed in to scan invoices.');
  }
  const token = await user.getIdToken();

  if (params.prepared.uploadStrategy === 'CHUNKED_BINARY') {
    return uploadInvoiceViaChunks({
      token,
      restaurantId: params.restaurantId,
      prepared: params.prepared,
      mode: params.mode,
      expectedVendorName: params.expectedVendorName,
      poNumber: params.poNumber,
      signal: params.signal,
      onProgress: params.onProgress,
    });
  }

  return uploadInvoiceViaMultipart({
    token,
    restaurantId: params.restaurantId,
    prepared: params.prepared,
    mode: params.mode,
    expectedVendorName: params.expectedVendorName,
    poNumber: params.poNumber,
    signal: params.signal,
    onProgress: params.onProgress,
  });
}
