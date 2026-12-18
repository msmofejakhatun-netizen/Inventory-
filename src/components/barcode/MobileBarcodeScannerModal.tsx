import React, { useCallback, useEffect, useRef, useState } from 'react';
import { BrowserMultiFormatReader } from '@zxing/browser';
import { BarcodeFormat as ZxingFormat, DecodeHintType } from '@zxing/library';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ExternalLink,
  Flashlight,
  FlashlightOff,
  Keyboard,
  PauseCircle,
  Play,
  RefreshCw,
  ScanBarcode,
  SwitchCamera,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { BarcodeFormat } from '../../types';
import {
  detectBarcodeFormat,
  mapZxingFormatToBarcodeFormat,
  normalizeBarcodeValue,
  shouldAcceptScanWithCooldown,
} from '../../utils/barcodeUtils';
import {
  ClassifiedCameraError,
  acquireCameraStreamWithFallback,
  classifyCameraError,
  consumePrimedCameraStreamPromise,
  disposePrimedCameraStream,
  hasCameraMediaDevicesSupport,
  inspectCameraEnvironment,
  isSecureCameraContext,
  primeCameraStreamFromUserGesture,
} from '../../utils/cameraScannerUtils';
import {
  SCANNER_VOLUME_LEVELS,
  ScannerSoundOutcome,
  ScannerSoundVolume,
  loadScannerSoundPreferences,
  playScannerTone,
  saveScannerSoundPreferences,
  unlockScannerAudio,
} from '../../utils/scannerSound';

export interface ScannedBarcodeEvent {
  code: string;
  format: BarcodeFormat;
  source: 'CAMERA' | 'MANUAL';
}

export interface ScannerFeedbackBanner {
  status: 'SUCCESS' | 'ERROR' | 'UNKNOWN' | 'INFO';
  title: string;
  detail?: string;
  unknownCode?: string;
  unknownFormat?: BarcodeFormat;
}

export interface ScannerViewportActions {
  resumeCamera: () => void;
  pauseCamera: () => void;
  isCameraPaused: boolean;
  isCameraActive: boolean;
  isContinuousMode: boolean;
}

interface MobileBarcodeScannerModalProps {
  isOpen: boolean;
  title?: string;
  subtitle?: string;
  allowContinuousMode?: boolean;
  defaultContinuousMode?: boolean;
  continuousMode?: boolean;
  onContinuousModeChange?: (next: boolean) => void;
  autoIncrementLabel?: string;
  autoIncrementEnabled?: boolean;
  onToggleAutoIncrement?: (next: boolean) => void;
  feedback?: ScannerFeedbackBanner | null;
  onClearFeedback?: () => void;
  onRegisterUnknownCode?: (code: string, format: BarcodeFormat) => void;
  onScanNextItem?: () => void;
  detailsSlot?:
    | React.ReactNode
    | ((actions: ScannerViewportActions) => React.ReactNode);
  pendingCountLabel?: string;
  onDoneReview?: () => void;
  onClose: () => void;
  onDetected: (event: ScannedBarcodeEvent) => ScannerSoundOutcome | void;
}

export const MobileBarcodeScannerModal: React.FC<MobileBarcodeScannerModalProps> = ({
  isOpen,
  title = 'Scan Barcode or QR Code',
  subtitle = 'Point your rear camera at an item barcode (EAN-13, EAN-8, UPC-A, Code 128) or QR label',
  allowContinuousMode = false,
  defaultContinuousMode = false,
  continuousMode: controlledContinuousMode,
  onContinuousModeChange,
  autoIncrementLabel = 'Auto-add 1 pack per scan',
  autoIncrementEnabled,
  onToggleAutoIncrement,
  feedback,
  onClearFeedback,
  onRegisterUnknownCode,
  onScanNextItem,
  detailsSlot,
  pendingCountLabel,
  onDoneReview,
  onClose,
  onDetected,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const controlsRef = useRef<{ stop: () => void } | null>(null);
  const cooldownMapRef = useRef<Map<string, number>>(new Map());
  const attemptIdRef = useRef(0);
  const permCleanupRef = useRef<(() => void) | null>(null);

  const onDetectedRef = useRef(onDetected);
  onDetectedRef.current = onDetected;

  const [internalContinuousMode, setInternalContinuousMode] = useState(defaultContinuousMode);
  const effectiveContinuousMode =
    typeof controlledContinuousMode === 'boolean'
      ? controlledContinuousMode
      : internalContinuousMode;
  const [soundEnabled, setSoundEnabled] = useState<boolean>(
    () => loadScannerSoundPreferences().enabled
  );
  const [soundVolume, setSoundVolume] = useState<ScannerSoundVolume>(
    () => loadScannerSoundPreferences().volume
  );
  const continuousModeRef = useRef(effectiveContinuousMode);
  continuousModeRef.current = effectiveContinuousMode;
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const soundVolumeRef = useRef(soundVolume);
  soundVolumeRef.current = soundVolume;

  const handleToggleSound = useCallback(() => {
    unlockScannerAudio();
    setSoundEnabled((prev) => {
      const next = !prev;
      saveScannerSoundPreferences({ enabled: next, volume: soundVolumeRef.current });
      if (next) {
        playScannerTone('SUCCESS', {
          enabled: true,
          volume: soundVolumeRef.current,
          bypassDedupe: true,
        });
      }
      return next;
    });
  }, []);

  const handleChangeSoundVolume = useCallback((nextVolume: ScannerSoundVolume) => {
    unlockScannerAudio();
    setSoundVolume(nextVolume);
    saveScannerSoundPreferences({ enabled: soundEnabledRef.current, volume: nextVolume });
    if (soundEnabledRef.current) {
      playScannerTone('SUCCESS', {
        enabled: true,
        volume: nextVolume,
        bypassDedupe: true,
      });
    }
  }, []);

  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [preferBackCamera, setPreferBackCamera] = useState(true);
  const [cameraState, setCameraState] = useState<'STARTING' | 'ACTIVE' | 'PAUSED' | 'ERROR'>('STARTING');
  const cameraStateRef = useRef(cameraState);
  cameraStateRef.current = cameraState;

  const [cameraError, setCameraError] = useState<ClassifiedCameraError | null>(null);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const torchOnRef = useRef(torchOn);
  torchOnRef.current = torchOn;
  const [manualInput, setManualInput] = useState('');

  const stopScannerControlsSafely = useCallback((controls: { stop: () => unknown } | null | undefined) => {
    if (!controls) return;
    try {
      const maybePromise = controls.stop();
      if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === 'function') {
        (maybePromise as Promise<unknown>).catch(() => {
          // @zxing/browser's decodeFromStream awaits switchTorch(false) after stopping tracks,
          // which rejects with DOMException("setPhotoOptions failed") in Chromium.
        });
      }
    } catch {
      // ignore synchronous stop failures
    }
  }, []);

  const releaseActiveMediaTracks = useCallback(() => {
    if (torchOnRef.current && streamRef.current) {
      const activeTrack = streamRef.current.getVideoTracks()[0];
      if (activeTrack && activeTrack.readyState === 'live' && typeof activeTrack.applyConstraints === 'function') {
        try {
          const p = activeTrack.applyConstraints({
            advanced: [{ torch: false } as MediaTrackConstraintSet],
          });
          if (p && typeof p.catch === 'function') {
            p.catch(() => {});
          }
        } catch {
          // ignore
        }
      }
    }

    stopScannerControlsSafely(controlsRef.current);
    controlsRef.current = null;

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // ignore
        }
      });
      streamRef.current = null;
    }

    if (videoRef.current) {
      try {
        videoRef.current.pause();
      } catch {
        // ignore
      }
      videoRef.current.srcObject = null;
    }
    setTorchOn(false);
    setTorchSupported(false);
  }, [stopScannerControlsSafely]);

  const stopCameraResources = useCallback(() => {
    attemptIdRef.current += 1;
    disposePrimedCameraStream();
    if (permCleanupRef.current) {
      permCleanupRef.current();
      permCleanupRef.current = null;
    }
    releaseActiveMediaTracks();
  }, [releaseActiveMediaTracks]);

  const startScanner = useCallback(
    async (targetDeviceId: string, targetBackCamera: boolean) => {
      // Stop any existing stream & invalidate previous async attempts before starting
      releaseActiveMediaTracks();
      if (permCleanupRef.current) {
        permCleanupRef.current();
        permCleanupRef.current = null;
      }

      const attemptId = ++attemptIdRef.current;
      setCameraState('STARTING');
      setCameraError(null);

      // Consume any synchronous gesture-primed stream BEFORE awaiting anything
      const primedPromise = consumePrimedCameraStreamPromise(targetBackCamera, targetDeviceId);

      // Fast pre-flight checks for non-HTTPS / unsupported browsers
      if (!isSecureCameraContext()) {
        if (primedPromise) {
          primedPromise.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {});
        }
        if (attemptId !== attemptIdRef.current) return;
        setCameraState('ERROR');
        setCameraError(
          classifyCameraError(null, {
            isSecureContext: false,
            hasMediaDevices: hasCameraMediaDevicesSupport(),
            isInIframe: false,
            iframeCameraPolicyBlocked: false,
            permissionState: 'unsupported',
            isAndroidChrome: false,
          })
        );
        return;
      }

      if (!hasCameraMediaDevicesSupport()) {
        if (primedPromise) {
          primedPromise.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {});
        }
        if (attemptId !== attemptIdRef.current) return;
        const { env } = await inspectCameraEnvironment();
        if (attemptId !== attemptIdRef.current) return;
        setCameraState('ERROR');
        setCameraError(classifyCameraError(null, env));
        return;
      }

      try {
        const { env, permissionStatusObj } = await inspectCameraEnvironment();
        if (attemptId !== attemptIdRef.current) {
          if (primedPromise) {
            primedPromise.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {});
          }
          return;
        }

        if (permissionStatusObj) {
          const handlePermChange = () => {
            if (
              permissionStatusObj.state === 'granted' &&
              cameraStateRef.current === 'ERROR'
            ) {
              void startScanner(targetDeviceId, targetBackCamera);
            }
          };
          permissionStatusObj.addEventListener?.('change', handlePermChange);
          permCleanupRef.current = () => {
            permissionStatusObj.removeEventListener?.('change', handlePermChange);
          };
        }

        if (env.iframeCameraPolicyBlocked) {
          if (primedPromise) {
            primedPromise.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {});
          }
          setCameraState('ERROR');
          setCameraError(
            classifyCameraError(
              Object.assign(new Error('Permissions policy blocked camera'), {
                name: 'NotAllowedError',
              }),
              env
            )
          );
          return;
        }

        const stream = await acquireCameraStreamWithFallback({
          selectedDeviceId: targetDeviceId,
          preferBackCamera: targetBackCamera,
          timeoutMs: 12000,
          primedPromise,
        });

        if (attemptId !== attemptIdRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        streamRef.current = stream;

        // Detect torch capability safely
        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack && typeof videoTrack.getCapabilities === 'function') {
          try {
            const caps = videoTrack.getCapabilities() as MediaTrackCapabilities & {
              torch?: boolean;
            };
            setTorchSupported(Boolean(caps?.torch));
          } catch {
            setTorchSupported(false);
          }
        }

        // Enumerate available camera lenses now that permission is granted
        try {
          const allDevices = await navigator.mediaDevices.enumerateDevices();
          const videoInputs = allDevices.filter((d) => d.kind === 'videoinput');
          if (attemptId === attemptIdRef.current) {
            setDevices(videoInputs);
          }
        } catch {
          // Non-fatal
        }

        const videoEl = videoRef.current;
        if (!videoEl || attemptId !== attemptIdRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        // Enforce Android Chrome & iOS Safari inline muted autoplay attributes
        videoEl.muted = true;
        videoEl.autoplay = true;
        videoEl.playsInline = true;
        videoEl.setAttribute('playsinline', 'true');
        videoEl.setAttribute('webkit-playsinline', 'true');
        videoEl.setAttribute('muted', '');

        const hints = new Map();
        hints.set(DecodeHintType.POSSIBLE_FORMATS, [
          ZxingFormat.EAN_13,
          ZxingFormat.EAN_8,
          ZxingFormat.UPC_A,
          ZxingFormat.CODE_128,
          ZxingFormat.QR_CODE,
        ]);
        hints.set(DecodeHintType.TRY_HARDER, true);

        const reader = new BrowserMultiFormatReader(hints, {
          delayBetweenScanAttempts: 180,
          delayBetweenScanSuccess: 350,
          tryPlayVideoTimeout: 8000,
        });

        const controls = await reader.decodeFromStream(stream, videoEl, (result) => {
          if (attemptId !== attemptIdRef.current || !result) return;
          const rawText = normalizeBarcodeValue(result.getText());
          if (!rawText) return;

          if (!shouldAcceptScanWithCooldown(cooldownMapRef.current, rawText, Date.now(), 1800)) {
            return;
          }

          const formatName = String(result.getBarcodeFormat?.() ?? '');
          const detectedFormat = formatName
            ? mapZxingFormatToBarcodeFormat(formatName)
            : detectBarcodeFormat(rawText);

          const isOneTimeMode = !continuousModeRef.current;
          if (isOneTimeMode) {
            stopCameraResources();
            setCameraState('PAUSED');
          }

          const outcome = onDetectedRef.current({
            code: rawText,
            format: detectedFormat,
            source: 'CAMERA',
          });
          const resolvedOutcome: ScannerSoundOutcome = outcome || 'SUCCESS';

          if (soundEnabledRef.current) {
            playScannerTone(resolvedOutcome, {
              enabled: true,
              volume: soundVolumeRef.current,
              dedupeKey: `cam::${rawText}`,
              dedupeMs: 400,
            });
          }

          if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            try {
              navigator.vibrate(resolvedOutcome === 'SUCCESS' ? 60 : resolvedOutcome === 'WARNING' ? [50, 40, 50] : [90, 50, 90]);
            } catch {
              // ignore
            }
          }
        });

        if (attemptId !== attemptIdRef.current) {
          stopScannerControlsSafely(controls);
          return;
        }
        controlsRef.current = controls;
        setCameraState('ACTIVE');
      } catch (err: unknown) {
        if (attemptId !== attemptIdRef.current) return;
        releaseActiveMediaTracks();
        const { env } = await inspectCameraEnvironment();
        if (attemptId !== attemptIdRef.current) return;
        setCameraState('ERROR');
        setCameraError(classifyCameraError(err, env));
      }
    },
    [releaseActiveMediaTracks, stopCameraResources, stopScannerControlsSafely]
  );

  useEffect(() => {
    if (!isOpen) {
      stopCameraResources();
      cooldownMapRef.current.clear();
      return;
    }
    if (typeof controlledContinuousMode !== 'boolean') {
      setInternalContinuousMode(defaultContinuousMode);
    }
  }, [isOpen, defaultContinuousMode, controlledContinuousMode, stopCameraResources]);

  useEffect(() => {
    if (!isOpen) return;
    void startScanner(selectedDeviceId, preferBackCamera);
    return () => {
      stopCameraResources();
    };
  }, [isOpen, selectedDeviceId, preferBackCamera, startScanner, stopCameraResources]);

  const handlePauseCamera = useCallback(() => {
    stopCameraResources();
    setCameraState('PAUSED');
  }, [stopCameraResources]);

  const handleResumeCamera = useCallback(() => {
    unlockScannerAudio();
    cooldownMapRef.current.clear();
    onScanNextItem?.();
    stopCameraResources();
    primeCameraStreamFromUserGesture(preferBackCamera);
    void startScanner(selectedDeviceId, preferBackCamera);
  }, [onScanNextItem, preferBackCamera, selectedDeviceId, startScanner, stopCameraResources]);

  const handleSetScanMode = useCallback(
    (nextContinuous: boolean) => {
      unlockScannerAudio();
      if (typeof controlledContinuousMode !== 'boolean') {
        setInternalContinuousMode(nextContinuous);
      }
      onContinuousModeChange?.(nextContinuous);
      // If user switches to Continuous Multi-Scan while camera is paused, resume camera immediately
      if (nextContinuous && cameraStateRef.current === 'PAUSED') {
        cooldownMapRef.current.clear();
        stopCameraResources();
        primeCameraStreamFromUserGesture(preferBackCamera);
        void startScanner(selectedDeviceId, preferBackCamera);
      }
    },
    [
      controlledContinuousMode,
      onContinuousModeChange,
      preferBackCamera,
      selectedDeviceId,
      startScanner,
      stopCameraResources,
    ]
  );

  const handleRetryCamera = () => {
    unlockScannerAudio();
    cooldownMapRef.current.clear();
    stopCameraResources();
    primeCameraStreamFromUserGesture(preferBackCamera);
    void startScanner(selectedDeviceId, preferBackCamera);
  };

  const handleToggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()?.[0];
    if (!track || track.readyState !== 'live' || typeof track.applyConstraints !== 'function') return;
    const nextTorch = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: nextTorch } as MediaTrackConstraintSet],
      });
      setTorchOn(nextTorch);
    } catch {
      setTorchSupported(false);
      setTorchOn(false);
    }
  };

  const handleSwitchCamera = () => {
    unlockScannerAudio();
    if (devices.length > 1) {
      if (!selectedDeviceId) {
        // When switching away from default rear camera, prefer opposite facing lens first
        const targetPattern = preferBackCamera
          ? /front|user|selfie|facetime/i
          : /back|rear|environment|world/i;
        const matchedOpposite = devices.find((d) => targetPattern.test(d.label || ''));
        if (matchedOpposite) {
          setPreferBackCamera((prev) => !prev);
          setSelectedDeviceId(matchedOpposite.deviceId);
          return;
        }
      }
      const currentIdx = devices.findIndex((d) => d.deviceId === selectedDeviceId);
      const nextIdx = (currentIdx + 1) % devices.length;
      const nextDevice = devices[nextIdx];
      if (/front|user|selfie/i.test(nextDevice.label || '')) {
        setPreferBackCamera(false);
      } else if (/back|rear|environment/i.test(nextDevice.label || '')) {
        setPreferBackCamera(true);
      }
      setSelectedDeviceId(nextDevice.deviceId);
    } else {
      const nextBack = !preferBackCamera;
      setSelectedDeviceId('');
      setPreferBackCamera(nextBack);
      primeCameraStreamFromUserGesture(nextBack);
    }
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    unlockScannerAudio();
    const cleaned = normalizeBarcodeValue(manualInput);
    if (!cleaned) return;
    if (!continuousModeRef.current && cameraStateRef.current === 'ACTIVE') {
      stopCameraResources();
      setCameraState('PAUSED');
    }
    const outcome = onDetected({
      code: cleaned,
      format: detectBarcodeFormat(cleaned),
      source: 'MANUAL',
    });
    const resolvedOutcome: ScannerSoundOutcome = outcome || 'SUCCESS';
    if (soundEnabledRef.current) {
      playScannerTone(resolvedOutcome, {
        enabled: true,
        volume: soundVolumeRef.current,
        dedupeKey: `manual::${cleaned}`,
        dedupeMs: 250,
      });
    }
    setManualInput('');
  };

  if (!isOpen) return null;

  const standaloneUrl = typeof window !== 'undefined' ? window.location.href : '';

  return (
    <div
      id="mobile-barcode-scanner-modal"
      className="fixed inset-0 z-[95] flex items-end sm:items-center justify-center bg-slate-950/80 backdrop-blur-xs p-0 sm:p-4"
      onClick={onClose}
      onPointerDown={() => unlockScannerAudio()}
      onKeyDown={() => unlockScannerAudio()}
    >
      <div
        className="w-full sm:max-w-xl max-h-[96vh] bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-4 py-3.5 bg-[#0D2149] text-white flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <ScanBarcode className="w-4 h-4 text-[#FF5A1F] shrink-0" />
              <h3 className="text-sm sm:text-base font-bold truncate">{title}</h3>
            </div>
            <p className="text-[11px] text-slate-300 mt-0.5 line-clamp-2">{subtitle}</p>
          </div>
          <button
            id="scanner-close-btn"
            type="button"
            onClick={onClose}
            aria-label="Close scanner"
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl bg-white/10 hover:bg-white/20 text-white shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Camera Viewport & Controls */}
        <div className="p-3.5 sm:p-4 space-y-3 overflow-y-auto">
          <div className="relative rounded-xl overflow-hidden bg-slate-950 aspect-[4/3] sm:aspect-video flex items-center justify-center border border-slate-800">
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              className={`w-full h-full object-cover ${
                cameraState === 'ACTIVE' ? 'opacity-100' : 'opacity-20'
              }`}
            />

            {/* Viewfinder Frame Overlay */}
            {cameraState === 'ACTIVE' && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
                <div className="w-64 max-w-full h-36 border-2 border-[#FF5A1F]/80 rounded-xl shadow-[0_0_0_9999px_rgba(2,6,23,0.38)] relative">
                  <div className="absolute inset-x-3 top-1/2 h-0.5 bg-[#FF5A1F]/90 -translate-y-1/2" />
                </div>
              </div>
            )}

            {cameraState === 'STARTING' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center text-white text-xs gap-2 p-4 text-center">
                <Camera className="w-8 h-8 text-[#FF5A1F] animate-pulse" />
                <span className="font-semibold">
                  {preferBackCamera ? 'Starting rear camera...' : 'Starting front camera...'}
                </span>
              </div>
            )}

            {cameraState === 'PAUSED' && (
              <div
                id="scanner-camera-paused-panel"
                className="absolute inset-0 flex flex-col items-center justify-center text-white text-xs p-4 text-center gap-2.5 bg-slate-950/90"
              >
                <div className="w-11 h-11 rounded-2xl bg-emerald-500/20 border border-emerald-400/40 flex items-center justify-center">
                  <CheckCircle2 className="w-6 h-6 text-emerald-400" />
                </div>
                <div className="space-y-0.5 max-w-xs">
                  <p className="font-bold text-sm text-white">
                    {effectiveContinuousMode ? 'Scanner Stopped' : 'Camera Paused (One-Time Scan)'}
                  </p>
                  <p className="text-[11px] text-slate-300 leading-snug">
                    {effectiveContinuousMode
                      ? 'Tap below to resume continuous barcode scanning.'
                      : 'Review or edit the scanned item quantity below, then tap Scan Next Item.'}
                  </p>
                </div>
                <button
                  id="scanner-scan-next-item-btn"
                  type="button"
                  onClick={handleResumeCamera}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-[#FF5A1F] hover:bg-[#e24c16] text-white font-bold text-xs shadow-sm transition-colors"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>{effectiveContinuousMode ? 'Resume Scanning' : 'Scan Next Item'}</span>
                </button>
              </div>
            )}

            {cameraState === 'ERROR' && cameraError && (
              <div
                id="scanner-camera-error-panel"
                className="absolute inset-0 flex flex-col items-center justify-center text-white text-xs p-4 sm:p-5 text-center gap-2.5 bg-slate-950/92 overflow-y-auto"
              >
                <AlertTriangle className="w-7 h-7 text-amber-400 shrink-0" />
                <div className="space-y-1 max-w-md">
                  <p className="font-bold text-sm text-white">{cameraError.title}</p>
                  <p className="text-slate-200 leading-relaxed">{cameraError.message}</p>
                </div>

                {cameraError.androidInstructions && cameraError.androidInstructions.length > 0 && (
                  <ol className="text-left text-[11px] text-slate-300 bg-white/5 border border-white/10 rounded-lg px-3 py-2 space-y-1 max-w-md w-full list-decimal list-inside">
                    {cameraError.androidInstructions.map((step, i) => (
                      <li key={i} className="leading-snug">
                        {step}
                      </li>
                    ))}
                  </ol>
                )}

                <div className="flex flex-wrap items-center justify-center gap-2 pt-0.5">
                  <button
                    id="scanner-retry-camera-btn"
                    type="button"
                    onClick={handleRetryCamera}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#FF5A1F] hover:bg-[#e24c16] text-white font-bold text-xs"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    Retry Camera
                  </button>

                  {cameraError.showOpenStandaloneHint && standaloneUrl && (
                    <a
                      href={standaloneUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-white/15 hover:bg-white/25 text-white font-bold text-xs border border-white/20"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      Open App in Browser Tab
                    </a>
                  )}
                </div>
              </div>
            )}

            {/* Floating Camera Action Buttons */}
            <div className="absolute top-2.5 right-2.5 flex items-center gap-1.5">
              {torchSupported && cameraState === 'ACTIVE' && (
                <button
                  type="button"
                  onClick={handleToggleTorch}
                  title={torchOn ? 'Turn off flashlight' : 'Turn on flashlight'}
                  className={`min-h-[40px] min-w-[40px] rounded-xl flex items-center justify-center border transition-colors ${
                    torchOn
                      ? 'bg-amber-400 text-slate-950 border-amber-300'
                      : 'bg-slate-900/75 text-white border-white/20 hover:bg-slate-900'
                  }`}
                >
                  {torchOn ? <Flashlight className="w-4 h-4" /> : <FlashlightOff className="w-4 h-4" />}
                </button>
              )}

              <button
                type="button"
                onClick={handleSwitchCamera}
                title="Switch camera"
                className="min-h-[40px] min-w-[40px] rounded-xl bg-slate-900/75 text-white border border-white/20 hover:bg-slate-900 flex items-center justify-center"
              >
                <SwitchCamera className="w-4 h-4" />
              </button>

              <button
                id="scanner-floating-sound-btn"
                type="button"
                onClick={handleToggleSound}
                aria-label={soundEnabled ? 'Mute scan beep' : 'Enable scan beep'}
                title={soundEnabled ? 'Mute scan beep' : 'Enable scan beep'}
                className="min-h-[40px] min-w-[40px] rounded-xl bg-slate-900/75 text-white border border-white/20 hover:bg-slate-900 flex items-center justify-center"
              >
                {soundEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
              </button>
            </div>
          </div>

          {/* Scanning Mode Selector & Camera Controls */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            {allowContinuousMode && (
              <div
                id="scanner-mode-selector"
                role="radiogroup"
                aria-label="Scanning mode"
                className="inline-flex items-center p-1 rounded-xl bg-stone-100 border border-stone-200 gap-1"
              >
                <button
                  id="scanner-mode-one-time-btn"
                  type="button"
                  role="radio"
                  aria-checked={!effectiveContinuousMode}
                  onClick={() => handleSetScanMode(false)}
                  className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold transition-colors whitespace-nowrap ${
                    !effectiveContinuousMode
                      ? 'bg-[#0D2149] text-white shadow-2xs'
                      : 'text-stone-600 hover:text-stone-900'
                  }`}
                >
                  One-Time Scan (Default)
                </button>
                <button
                  id="scanner-mode-multi-btn"
                  type="button"
                  role="radio"
                  aria-checked={effectiveContinuousMode}
                  onClick={() => handleSetScanMode(true)}
                  className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold transition-colors whitespace-nowrap ${
                    effectiveContinuousMode
                      ? 'bg-[#0D2149] text-white shadow-2xs'
                      : 'text-stone-600 hover:text-stone-900'
                  }`}
                >
                  Continuous Multi-Scan
                </button>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 ml-auto">
              {cameraState === 'ACTIVE' && effectiveContinuousMode && (
                <button
                  id="scanner-stop-scanning-btn"
                  type="button"
                  onClick={handlePauseCamera}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-bold transition-colors"
                >
                  <PauseCircle className="w-3.5 h-3.5" />
                  <span>Stop Scanning</span>
                </button>
              )}

              {cameraState === 'PAUSED' && (
                <button
                  id="scanner-resume-inline-btn"
                  type="button"
                  onClick={handleResumeCamera}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[#FF5A1F]/10 hover:bg-[#FF5A1F]/20 text-[#FF5A1F] border border-[#FF5A1F]/30 text-[11px] font-bold transition-colors"
                >
                  <Play className="w-3 h-3 fill-current" />
                  <span>{effectiveContinuousMode ? 'Resume' : 'Scan Next'}</span>
                </button>
              )}

              {devices.length > 1 && (
                <select
                  value={selectedDeviceId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setSelectedDeviceId(nextId);
                    if (!nextId) setPreferBackCamera(true);
                  }}
                  aria-label="Select camera"
                  className="px-2.5 py-1.5 rounded-lg border border-stone-300 bg-white text-xs text-stone-800 max-w-[180px]"
                >
                  <option value="">Default Rear Camera</option>
                  {devices.map((dev, idx) => (
                    <option key={dev.deviceId} value={dev.deviceId}>
                      {dev.label || `Camera ${idx + 1}`}
                    </option>
                  ))}
                </select>
              )}

              {typeof autoIncrementEnabled === 'boolean' && onToggleAutoIncrement && (
                <label className="inline-flex items-center gap-2 cursor-pointer select-none px-2.5 py-1.5 rounded-lg bg-stone-50 border border-stone-200">
                  <input
                    type="checkbox"
                    checked={autoIncrementEnabled}
                    onChange={(e) => onToggleAutoIncrement(e.target.checked)}
                    className="h-4 w-4 rounded border-stone-300 text-[#FF5A1F] focus:ring-[#FF5A1F]"
                  />
                  <span className="font-semibold text-stone-800">{autoIncrementLabel}</span>
                </label>
              )}
            </div>
          </div>

          {/* Beep Sound ON/OFF & Volume Control (Low / Medium / High) */}
          <div
            id="scanner-sound-controls"
            className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 rounded-xl bg-stone-50 border border-stone-200 text-[11px]"
          >
            <button
              id="scanner-sound-toggle-btn"
              type="button"
              role="switch"
              aria-checked={soundEnabled}
              onClick={handleToggleSound}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg font-bold border transition-colors whitespace-nowrap ${
                soundEnabled
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                  : 'bg-white text-stone-500 border-stone-300 hover:bg-stone-100'
              }`}
            >
              {soundEnabled ? (
                <Volume2 className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <VolumeX className="w-3.5 h-3.5 text-stone-400" />
              )}
              <span>Sound: {soundEnabled ? 'ON' : 'OFF'}</span>
            </button>

            <div
              id="scanner-volume-selector"
              role="radiogroup"
              aria-label="Beep volume level"
              className={`inline-flex items-center gap-1 transition-opacity ${
                soundEnabled ? 'opacity-100' : 'opacity-45'
              }`}
            >
              <span className="text-stone-500 font-semibold mr-1">Volume:</span>
              {SCANNER_VOLUME_LEVELS.map((lvl) => {
                const active = soundVolume === lvl.value;
                return (
                  <button
                    key={lvl.value}
                    id={`scanner-volume-${lvl.value.toLowerCase()}-btn`}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={!soundEnabled}
                    onClick={() => handleChangeSoundVolume(lvl.value)}
                    className={`px-2 py-1 rounded-md font-bold transition-colors border whitespace-nowrap ${
                      active
                        ? 'bg-[#0D2149] text-white border-[#0D2149]'
                        : 'bg-white text-stone-600 border-stone-200 hover:bg-stone-100'
                    }`}
                  >
                    {lvl.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Live Scan Feedback Banner */}
          {feedback && (
            <div
              id="scanner-feedback-banner"
              className={`p-3 rounded-xl border text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${
                feedback.status === 'SUCCESS'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : feedback.status === 'ERROR'
                  ? 'bg-rose-50 border-rose-200 text-rose-900'
                  : feedback.status === 'UNKNOWN'
                  ? 'bg-amber-50 border-amber-200 text-amber-950'
                  : 'bg-slate-50 border-slate-200 text-slate-800'
              }`}
            >
              <div className="flex items-start gap-2 min-w-0">
                {feedback.status === 'SUCCESS' ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle
                    className={`w-4 h-4 shrink-0 mt-0.5 ${
                      feedback.status === 'ERROR' ? 'text-rose-600' : 'text-amber-600'
                    }`}
                  />
                )}
                <div className="min-w-0">
                  <p className="font-bold">{feedback.title}</p>
                  {feedback.detail && <p className="text-[11px] mt-0.5 opacity-90">{feedback.detail}</p>}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {feedback.status === 'UNKNOWN' &&
                  feedback.unknownCode &&
                  onRegisterUnknownCode && (
                    <button
                      type="button"
                      onClick={() =>
                        onRegisterUnknownCode(
                          feedback.unknownCode!,
                          feedback.unknownFormat || detectBarcodeFormat(feedback.unknownCode!)
                        )
                      }
                      className="px-3 py-1.5 rounded-lg bg-[#0D2149] hover:bg-[#153168] text-white font-bold text-[11px]"
                    >
                      Register New Item
                    </button>
                  )}
                {onClearFeedback && (
                  <button
                    type="button"
                    onClick={onClearFeedback}
                    className="px-2 py-1 rounded text-[11px] font-semibold hover:bg-black/5"
                  >
                    Dismiss
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Optional Parent Details Slot (e.g. Scanned Item Card + Editable Pending Issue List) */}
          {detailsSlot &&
            (typeof detailsSlot === 'function'
              ? detailsSlot({
                  resumeCamera: handleResumeCamera,
                  pauseCamera: handlePauseCamera,
                  isCameraPaused: cameraState === 'PAUSED',
                  isCameraActive: cameraState === 'ACTIVE',
                  isContinuousMode: effectiveContinuousMode,
                })
              : detailsSlot)}

          {/* Manual / Bluetooth HID Barcode Entry Fallback */}
          <form onSubmit={handleManualSubmit} className="pt-2 border-t border-stone-200">
            <label
              htmlFor="scanner-manual-barcode-input"
              className="flex items-center gap-1.5 text-[11px] font-bold text-[#0D2149] uppercase tracking-wider mb-1.5"
            >
              <Keyboard className="w-3.5 h-3.5 text-[#FF5A1F]" />
              <span>Manual Entry / USB &amp; Bluetooth Scanner</span>
            </label>
            <div className="flex gap-2">
              <input
                id="scanner-manual-barcode-input"
                type="text"
                value={manualInput}
                onChange={(e) => setManualInput(e.target.value)}
                placeholder="Type or scan barcode number and press Enter..."
                className="flex-1 min-h-[44px] px-3 py-2 text-sm font-mono font-semibold border border-stone-300 rounded-xl bg-white text-stone-900 focus:outline-none focus:ring-2 focus:ring-[#FF5A1F]/25 focus:border-[#FF5A1F]"
              />
              <button
                id="scanner-manual-submit-btn"
                type="submit"
                disabled={!manualInput.trim()}
                className="min-h-[44px] px-4 rounded-xl bg-[#0D2149] hover:bg-[#153168] text-white text-xs font-bold disabled:opacity-50 shrink-0"
              >
                Lookup
              </button>
            </div>
          </form>
        </div>

        {/* Sticky Bottom Thumb-Zone Action Bar */}
        <div className="px-4 py-3 bg-stone-50 border-t border-stone-200 flex items-center justify-between gap-3 shrink-0">
          <span className="text-xs font-semibold text-stone-600">
            {pendingCountLabel || 'Supports EAN-13, EAN-8, UPC-A, Code 128 & QR'}
          </span>
          <div className="flex items-center gap-2">
            {onDoneReview ? (
              <button
                id="scanner-done-review-btn"
                type="button"
                onClick={onDoneReview}
                className="min-h-[42px] px-4 rounded-xl bg-[#FF5A1F] hover:bg-[#e24c16] text-white text-xs font-bold shadow-xs"
              >
                Review List &amp; Confirm
              </button>
            ) : (
              <button
                type="button"
                onClick={onClose}
                className="min-h-[42px] px-4 rounded-xl border border-stone-300 bg-white text-stone-700 text-xs font-bold hover:bg-stone-100"
              >
                Close Scanner
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
