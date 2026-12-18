export type CameraPermissionState = 'granted' | 'prompt' | 'denied' | 'unsupported';

export type CameraErrorCode =
  | 'HTTPS_REQUIRED'
  | 'UNSUPPORTED_BROWSER'
  | 'IFRAME_BLOCKED'
  | 'PERMISSION_NOT_GRANTED'
  | 'PERMISSION_BLOCKED'
  | 'NO_CAMERA'
  | 'CAMERA_IN_USE'
  | 'OVERCONSTRAINED'
  | 'UNKNOWN';

export interface CameraEnvironmentStatus {
  isSecureContext: boolean;
  hasMediaDevices: boolean;
  isInIframe: boolean;
  iframeCameraPolicyBlocked: boolean;
  permissionState: CameraPermissionState;
  isAndroidChrome: boolean;
}

export interface ClassifiedCameraError {
  code: CameraErrorCode;
  title: string;
  message: string;
  androidInstructions?: string[];
  showOpenStandaloneHint: boolean;
}

interface PendingGestureStream {
  promise: Promise<MediaStream>;
  preferBackCamera: boolean;
  createdAt: number;
}

let pendingGestureStream: PendingGestureStream | null = null;

function stopStreamQuietly(stream: MediaStream | null | undefined) {
  if (!stream) return;
  try {
    stream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        // ignore track stop failures
      }
    });
  } catch {
    // ignore
  }
}

export function isSecureCameraContext(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.isSecureContext) return true;
  const proto = window.location?.protocol;
  const host = window.location?.hostname;
  return proto === 'https:' || host === 'localhost' || host === '127.0.0.1';
}

export function hasCameraMediaDevicesSupport(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function')
  );
}

export function detectEmbeddedIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function detectIframeCameraPolicyBlocked(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const docAny = document as unknown as {
      permissionsPolicy?: { allowsFeature?: (feature: string) => boolean };
      featurePolicy?: { allowsFeature?: (feature: string) => boolean };
    };
    if (typeof docAny?.permissionsPolicy?.allowsFeature === 'function') {
      return !docAny.permissionsPolicy.allowsFeature('camera');
    }
    if (typeof docAny?.featurePolicy?.allowsFeature === 'function') {
      return !docAny.featurePolicy.allowsFeature('camera');
    }
  } catch {
    // Permissions-Policy JS API unavailable in this browser
  }
  return false;
}

export async function queryCameraPermissionState(): Promise<{
  state: CameraPermissionState;
  statusObj: PermissionStatus | null;
}> {
  if (typeof navigator === 'undefined' || !navigator.permissions?.query) {
    return { state: 'unsupported', statusObj: null };
  }
  try {
    const status = await navigator.permissions.query({ name: 'camera' as PermissionName });
    if (status.state === 'granted' || status.state === 'prompt' || status.state === 'denied') {
      return { state: status.state, statusObj: status };
    }
    return { state: 'unsupported', statusObj: status };
  } catch {
    return { state: 'unsupported', statusObj: null };
  }
}

export async function inspectCameraEnvironment(): Promise<{
  env: CameraEnvironmentStatus;
  permissionStatusObj: PermissionStatus | null;
}> {
  const isSecureContext = isSecureCameraContext();
  const hasMediaDevices = hasCameraMediaDevicesSupport();
  const isInIframe = detectEmbeddedIframe();
  const iframeCameraPolicyBlocked = detectIframeCameraPolicyBlocked();
  const { state: permissionState, statusObj } = await queryCameraPermissionState();
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const isAndroidChrome = /android/i.test(ua) && /chrome/i.test(ua);

  return {
    env: {
      isSecureContext,
      hasMediaDevices,
      isInIframe,
      iframeCameraPolicyBlocked,
      permissionState,
      isAndroidChrome,
    },
    permissionStatusObj: statusObj,
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(timeoutMessage);
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);

    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function shouldFallbackCameraConstraintError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  return (
    name === 'OverconstrainedError' ||
    name === 'ConstraintNotSatisfiedError' ||
    name === 'NotFoundError' ||
    name === 'DevicesNotFoundError'
  );
}

/**
 * Initiates navigator.mediaDevices.getUserMedia synchronously inside a user click handler
 * (e.g. "SCAN ITEM TO ISSUE" or "Retry Camera") so Android Chrome retains transient user activation.
 */
export function primeCameraStreamFromUserGesture(preferBackCamera: boolean = true): void {
  disposePrimedCameraStream();
  if (!isSecureCameraContext() || !hasCameraMediaDevicesSupport()) {
    return;
  }
  if (detectIframeCameraPolicyBlocked()) {
    return;
  }

  const constraints: MediaStreamConstraints = {
    video: {
      facingMode: { ideal: preferBackCamera ? 'environment' : 'user' },
      width: { ideal: 1280 },
      height: { ideal: 720 },
    },
    audio: false,
  };

  try {
    const promise = navigator.mediaDevices.getUserMedia(constraints);
    // Attach no-op catch to prevent unhandled rejection if modal closes before consumption
    promise.catch(() => {});
    pendingGestureStream = {
      promise,
      preferBackCamera,
      createdAt: Date.now(),
    };
  } catch {
    pendingGestureStream = null;
  }
}

export function consumePrimedCameraStreamPromise(
  preferBackCamera: boolean,
  selectedDeviceId?: string
): Promise<MediaStream> | null {
  if (!pendingGestureStream) return null;
  const candidate = pendingGestureStream;
  pendingGestureStream = null;

  const isFresh = Date.now() - candidate.createdAt < 4000;
  if (selectedDeviceId || !isFresh || candidate.preferBackCamera !== preferBackCamera) {
    candidate.promise.then((stream) => stopStreamQuietly(stream)).catch(() => {});
    return null;
  }

  return candidate.promise;
}

export function disposePrimedCameraStream(): void {
  if (!pendingGestureStream) return;
  const candidate = pendingGestureStream;
  pendingGestureStream = null;
  candidate.promise.then((stream) => stopStreamQuietly(stream)).catch(() => {});
}

export async function acquireCameraStreamWithFallback(options: {
  selectedDeviceId?: string;
  preferBackCamera?: boolean;
  timeoutMs?: number;
  primedPromise?: Promise<MediaStream> | null;
}): Promise<MediaStream> {
  const {
    selectedDeviceId = '',
    preferBackCamera = true,
    timeoutMs = 12000,
    primedPromise = null,
  } = options;

  if (!hasCameraMediaDevicesSupport()) {
    const err = new Error('Camera API not supported in this browser.');
    err.name = 'UnsupportedBrowserError';
    throw err;
  }

  if (primedPromise) {
    try {
      return await withTimeout(
        primedPromise,
        timeoutMs,
        'Camera startup timed out. Tap Retry Camera.'
      );
    } catch (err) {
      if (!shouldFallbackCameraConstraintError(err)) {
        throw err;
      }
      // Fall through to progressive constraint fallbacks below
    }
  }

  const constraintTiers: MediaStreamConstraints[] = [];
  if (selectedDeviceId) {
    constraintTiers.push({
      video: {
        deviceId: { exact: selectedDeviceId },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });
    constraintTiers.push({
      video: { deviceId: { exact: selectedDeviceId } },
      audio: false,
    });
  }

  constraintTiers.push({
    video: {
      facingMode: { ideal: preferBackCamera ? 'environment' : 'user' },
      width: { ideal: 1280 },
      height: { ideal: 720 },
    },
    audio: false,
  });

  constraintTiers.push({
    video: {
      facingMode: preferBackCamera ? 'environment' : 'user',
    },
    audio: false,
  });

  constraintTiers.push({
    video: true,
    audio: false,
  });

  let lastError: unknown = null;
  for (const constraints of constraintTiers) {
    try {
      return await withTimeout(
        navigator.mediaDevices.getUserMedia(constraints),
        timeoutMs,
        'Camera startup timed out. Tap Retry Camera.'
      );
    } catch (err) {
      lastError = err;
      if (!shouldFallbackCameraConstraintError(err)) {
        throw err;
      }
    }
  }

  throw lastError || new Error('Unable to access device camera.');
}

export function classifyCameraError(
  err: unknown,
  env: CameraEnvironmentStatus
): ClassifiedCameraError {
  if (!env.isSecureContext) {
    return {
      code: 'HTTPS_REQUIRED',
      title: 'Secure HTTPS Connection Required',
      message:
        'Mobile browsers block camera access on insecure HTTP connections. Open STOQO over HTTPS to scan barcodes with your camera.',
      showOpenStandaloneHint: false,
    };
  }

  if (!env.hasMediaDevices || (err instanceof Error && err.name === 'UnsupportedBrowserError')) {
    return {
      code: 'UNSUPPORTED_BROWSER',
      title: 'Browser Does Not Support Camera Scanning',
      message:
        'This browser or in-app WebView does not support live camera video capture. Open STOQO in Android Chrome (or use manual / USB / Bluetooth barcode entry below).',
      showOpenStandaloneHint: env.isInIframe,
    };
  }

  const errName = err instanceof Error ? err.name : '';
  const errMsg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const lowerMsg = errMsg.toLowerCase();

  if (
    env.iframeCameraPolicyBlocked ||
    (errName === 'NotAllowedError' &&
      env.isInIframe &&
      (lowerMsg.includes('policy') ||
        lowerMsg.includes('feature') ||
        env.permissionState === 'granted'))
  ) {
    return {
      code: 'IFRAME_BLOCKED',
      title: 'Camera Blocked by Embedded Preview Frame',
      message:
        'The current embedded preview iframe blocks camera permissions. Open the deployed HTTPS STOQO app directly in a full Android Chrome tab to scan barcodes with your rear camera.',
      androidInstructions: [
        'Tap "Open App in Browser Tab" below or open the deployed HTTPS app URL directly in Android Chrome.',
        'When prompted in Chrome, tap "Allow" for camera access.',
      ],
      showOpenStandaloneHint: true,
    };
  }

  if (
    errName === 'NotAllowedError' ||
    errName === 'PermissionDeniedError' ||
    errName === 'SecurityError' ||
    lowerMsg.includes('permission') ||
    lowerMsg.includes('denied')
  ) {
    if (env.permissionState === 'denied') {
      return {
        code: 'PERMISSION_BLOCKED',
        title: 'Camera Permission Permanently Blocked',
        message:
          'Camera access is blocked in your browser site settings. Enable camera permission for this website and tap Retry Camera.',
        androidInstructions: [
          'In Android Chrome, tap the lock or settings icon next to the website address bar.',
          'Tap Permissions → Camera → choose "Allow".',
          'Return to this tab and tap "Retry Camera".',
        ],
        showOpenStandaloneHint: env.isInIframe,
      };
    }

    return {
      code: 'PERMISSION_NOT_GRANTED',
      title: 'Camera Permission Not Granted',
      message:
        'Camera permission is required to scan item barcodes. Tap Retry Camera below and choose "Allow" when your browser prompts.',
      androidInstructions: env.isInIframe
        ? [
            'If no permission prompt appears inside this preview, tap "Open App in Browser Tab" below to run on the full HTTPS page.',
          ]
        : ['Tap "Retry Camera" below and select "Allow" / "While using the app".'],
      showOpenStandaloneHint: env.isInIframe,
    };
  }

  if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
    return {
      code: 'NO_CAMERA',
      title: 'No Camera Detected',
      message:
        'No usable camera was found on this device. Connect a camera or enter/scan barcodes manually below.',
      showOpenStandaloneHint: false,
    };
  }

  if (
    errName === 'NotReadableError' ||
    errName === 'TrackStartError' ||
    errName === 'AbortError' ||
    lowerMsg.includes('in use')
  ) {
    return {
      code: 'CAMERA_IN_USE',
      title: 'Camera Already in Use',
      message:
        'The camera is currently being used by another application or browser tab. Close other camera apps and tap Retry Camera.',
      showOpenStandaloneHint: false,
    };
  }

  if (errName === 'OverconstrainedError' || errName === 'ConstraintNotSatisfiedError') {
    return {
      code: 'OVERCONSTRAINED',
      title: 'Camera Mode Not Supported',
      message:
        'The requested rear camera resolution is not supported on this device. Tap Retry Camera or Switch Camera.',
      showOpenStandaloneHint: false,
    };
  }

  if (errName === 'TimeoutError' || lowerMsg.includes('timed out')) {
    return {
      code: 'CAMERA_IN_USE',
      title: 'Camera Startup Timed Out',
      message:
        'The device camera did not respond in time. Ensure no other app is holding the camera and tap Retry Camera.',
      showOpenStandaloneHint: env.isInIframe,
    };
  }

  return {
    code: 'UNKNOWN',
    title: 'Unable to Start Camera Scanner',
    message:
      errMsg ||
      'Camera initialization failed. Tap Retry Camera or use manual / Bluetooth barcode entry below.',
    showOpenStandaloneHint: env.isInIframe,
  };
}
