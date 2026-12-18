import React, { useEffect, useRef, useState } from 'react';
import JsBarcode from 'jsbarcode';
import QRCode from 'qrcode';
import type { BarcodeFormat } from '../../types';
import { validateBarcodeByFormat } from '../../utils/barcodeUtils';

interface BarcodeSvgPreviewProps {
  value: string;
  format: BarcodeFormat;
  height?: number;
  width?: number;
  qrSize?: number;
  displayValue?: boolean;
  className?: string;
}

function mapFormatToJsBarcode(format: BarcodeFormat): string {
  switch (format) {
    case 'EAN13':
      return 'EAN13';
    case 'EAN8':
      return 'EAN8';
    case 'UPCA':
      return 'UPC';
    default:
      return 'CODE128';
  }
}

export const BarcodeSvgPreview: React.FC<BarcodeSvgPreviewProps> = ({
  value,
  format,
  height = 54,
  width = 1.8,
  qrSize = 128,
  displayValue = true,
  className = '',
}) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [renderError, setRenderError] = useState<string | null>(null);

  const trimmed = (value || '').trim();

  useEffect(() => {
    setRenderError(null);
    if (!trimmed) {
      setQrDataUrl('');
      return;
    }

    const validation = validateBarcodeByFormat(trimmed, format);
    if (!validation.valid) {
      setQrDataUrl('');
      setRenderError(validation.error || 'Invalid barcode value for selected format.');
      return;
    }

    if (format === 'QR') {
      let active = true;
      QRCode.toDataURL(trimmed, {
        width: qrSize * 2,
        margin: 1,
        errorCorrectionLevel: 'M',
        color: {
          dark: '#0D2149',
          light: '#FFFFFF',
        },
      })
        .then((url) => {
          if (active) setQrDataUrl(url);
        })
        .catch(() => {
          if (active) setRenderError('Unable to generate QR preview.');
        });
      return () => {
        active = false;
      };
    }

    const svgEl = svgRef.current;
    if (!svgEl) return;

    try {
      while (svgEl.firstChild) {
        svgEl.removeChild(svgEl.firstChild);
      }
      JsBarcode(svgEl, trimmed, {
        format: mapFormatToJsBarcode(format),
        lineColor: '#0f172a',
        background: '#ffffff',
        width,
        height,
        displayValue,
        font: 'monospace',
        fontSize: 12,
        margin: 4,
      });
    } catch (err) {
      setRenderError(
        err instanceof Error ? err.message : 'Unable to render barcode in this format.'
      );
    }
  }, [trimmed, format, height, width, qrSize, displayValue]);

  if (!trimmed) {
    return (
      <div className={`text-xs text-stone-400 italic py-4 text-center ${className}`}>
        No barcode value entered yet
      </div>
    );
  }

  if (renderError) {
    return (
      <div
        className={`rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] font-medium text-amber-800 text-center ${className}`}
      >
        {renderError}
      </div>
    );
  }

  if (format === 'QR') {
    return (
      <div className={`inline-flex flex-col items-center justify-center ${className}`}>
        {qrDataUrl ? (
          <img
            src={qrDataUrl}
            alt={`QR code for ${trimmed}`}
            style={{ width: qrSize, height: qrSize }}
            className="rounded border border-stone-200 bg-white p-1"
          />
        ) : null}
      </div>
    );
  }

  return (
    <div className={`inline-flex flex-col items-center justify-center max-w-full overflow-x-auto ${className}`}>
      <svg ref={svgRef} className="max-w-full h-auto bg-white rounded" />
    </div>
  );
};
