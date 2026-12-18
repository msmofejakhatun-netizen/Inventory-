import JsBarcode from 'jsbarcode';
import QRCode from 'qrcode';
import { jsPDF } from 'jspdf';
import type { BarcodeFormat, Item } from '../../types';
import {
  detectBarcodeFormat,
  formatPackConversionSummary,
  validateBarcodeByFormat,
} from '../../utils/barcodeUtils';

export type LabelPresetId =
  | 'THERMAL_50x25'
  | 'THERMAL_38x25'
  | 'THERMAL_50x50'
  | 'THERMAL_100x50'
  | 'A4_24_PER_PAGE'
  | 'A4_30_PER_PAGE';

export interface LabelPresetSpec {
  id: LabelPresetId;
  label: string;
  description: string;
  isA4Sheet: boolean;
  widthMm: number;
  heightMm: number;
  columns?: number;
  rows?: number;
}

export const LABEL_PRESETS: LabelPresetSpec[] = [
  {
    id: 'THERMAL_50x25',
    label: '50 × 25 mm (Thermal Sticker)',
    description: 'Standard thermal barcode roll sticker',
    isA4Sheet: false,
    widthMm: 50,
    heightMm: 25,
  },
  {
    id: 'THERMAL_38x25',
    label: '38 × 25 mm (Compact Thermal)',
    description: 'Compact shelf & packet sticker',
    isA4Sheet: false,
    widthMm: 38,
    heightMm: 25,
  },
  {
    id: 'THERMAL_50x50',
    label: '50 × 50 mm (Square QR / Box)',
    description: 'Ideal for QR codes & containers',
    isA4Sheet: false,
    widthMm: 50,
    heightMm: 50,
  },
  {
    id: 'THERMAL_100x50',
    label: '100 × 50 mm (Wide Carton)',
    description: 'Large carton & rack label',
    isA4Sheet: false,
    widthMm: 100,
    heightMm: 50,
  },
  {
    id: 'A4_24_PER_PAGE',
    label: 'A4 Sheet (24 Labels · 3×8)',
    description: '63.5 × 33.9 mm labels on A4 sheet',
    isA4Sheet: true,
    widthMm: 63.5,
    heightMm: 33.9,
    columns: 3,
    rows: 8,
  },
  {
    id: 'A4_30_PER_PAGE',
    label: 'A4 Sheet (30 Labels · 3×10)',
    description: '64 × 27 mm labels on A4 sheet',
    isA4Sheet: true,
    widthMm: 64,
    heightMm: 27,
    columns: 3,
    rows: 10,
  },
];

export interface PrintableBarcodeLabelData {
  item: Item;
  restaurantName: string;
  currencySymbol: string;
  includePrice?: boolean;
  copies: number;
}

function mapJsBarcodeFormat(format: BarcodeFormat): string {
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

export async function renderBarcodeGraphicDataUrl(
  code: string,
  format: BarcodeFormat
): Promise<string> {
  const trimmed = (code || '').trim();
  const check = validateBarcodeByFormat(trimmed, format);
  const safeFormat: BarcodeFormat = check.valid ? format : 'CODE128';

  if (safeFormat === 'QR') {
    return QRCode.toDataURL(trimmed, {
      width: 320,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#0f172a', light: '#ffffff' },
    });
  }

  const canvas = document.createElement('canvas');
  try {
    JsBarcode(canvas, trimmed, {
      format: mapJsBarcodeFormat(safeFormat),
      lineColor: '#0f172a',
      background: '#ffffff',
      width: 2.6,
      height: 82,
      displayValue: true,
      font: 'monospace',
      fontSize: 16,
      margin: 6,
    });
  } catch {
    JsBarcode(canvas, trimmed, {
      format: 'CODE128',
      lineColor: '#0f172a',
      background: '#ffffff',
      width: 2.4,
      height: 82,
      displayValue: true,
      font: 'monospace',
      fontSize: 16,
      margin: 6,
    });
  }
  return canvas.toDataURL('image/png');
}

export async function renderBarcodeGraphicSvgString(
  code: string,
  format: BarcodeFormat
): Promise<string> {
  const trimmed = (code || '').trim();
  const check = validateBarcodeByFormat(trimmed, format);
  const safeFormat: BarcodeFormat = check.valid ? format : 'CODE128';

  if (safeFormat === 'QR') {
    return QRCode.toString(trimmed, {
      type: 'svg',
      margin: 1,
      errorCorrectionLevel: 'M',
      color: { dark: '#0f172a', light: '#ffffff' },
    });
  }

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  JsBarcode(svg, trimmed, {
    format: mapJsBarcodeFormat(safeFormat),
    lineColor: '#0f172a',
    background: '#ffffff',
    width: 2,
    height: 70,
    displayValue: true,
    font: 'monospace',
    fontSize: 14,
    margin: 6,
  });
  return new XMLSerializer().serializeToString(svg);
}

/**
 * Renders a complete crisp high-DPI PNG sticker card (Restaurant Name, Item Name, Barcode/QR, Internal Code, Pack Info).
 */
export async function renderCompleteLabelPngDataUrl(params: {
  item: Item;
  restaurantName: string;
  currencySymbol: string;
  includePrice?: boolean;
  widthMm: number;
  heightMm: number;
}): Promise<string> {
  const { item, restaurantName, currencySymbol, includePrice, widthMm, heightMm } = params;
  const pxPerMm = 11.8; // ~300 DPI equivalent
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(300, Math.round(widthMm * pxPerMm));
  canvas.height = Math.max(200, Math.round(heightMm * pxPerMm));
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const w = canvas.width;
  const h = canvas.height;
  const pad = Math.round(w * 0.045);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);

  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, w - 2, h - 2);

  const code = (item.barcode || item.internalItemCode || item.id).trim();
  const format = item.barcodeFormat || detectBarcodeFormat(code);
  const codeDataUrl = await renderBarcodeGraphicDataUrl(code, format);

  const codeImg = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = codeDataUrl;
  });

  // Top Header: Restaurant Name & Internal Code
  const headerFont = Math.max(14, Math.round(h * 0.068));
  ctx.fillStyle = '#475569';
  ctx.font = `700 ${headerFont}px sans-serif`;
  ctx.textBaseline = 'top';
  ctx.fillText((restaurantName || 'STOQO STORE').toUpperCase().slice(0, 32), pad, pad);

  if (item.internalItemCode) {
    ctx.font = `700 ${Math.max(12, Math.round(headerFont * 0.9))}px monospace`;
    ctx.textAlign = 'right';
    ctx.fillStyle = '#0D2149';
    ctx.fillText(item.internalItemCode, w - pad, pad);
    ctx.textAlign = 'left';
  }

  // Item Name
  const nameFont = Math.max(18, Math.round(h * 0.095));
  ctx.fillStyle = '#0f172a';
  ctx.font = `800 ${nameFont}px sans-serif`;
  const nameY = pad + headerFont + Math.round(h * 0.025);
  ctx.fillText(item.name.slice(0, 34), pad, nameY, w - pad * 2);

  const footerFont = Math.max(13, Math.round(h * 0.064));
  const footerY = h - pad - footerFont;

  // Barcode / QR image centered in middle area
  const imgTop = nameY + nameFont + Math.round(h * 0.03);
  const imgMaxHeight = Math.max(60, footerY - imgTop - Math.round(h * 0.03));
  const imgMaxWidth = w - pad * 2;

  if (format === 'QR') {
    const qrSide = Math.min(imgMaxWidth * 0.52, imgMaxHeight);
    const qrX = pad;
    const qrY = imgTop + (imgMaxHeight - qrSide) / 2;
    ctx.drawImage(codeImg, qrX, qrY, qrSide, qrSide);

    // Side metadata beside QR
    const metaX = qrX + qrSide + pad;
    const metaFont = Math.max(14, Math.round(h * 0.065));
    ctx.fillStyle = '#0D2149';
    ctx.font = `700 ${metaFont}px monospace`;
    ctx.fillText(code.slice(0, 22), metaX, qrY + 4, w - metaX - pad);
    ctx.fillStyle = '#475569';
    ctx.font = `600 ${Math.max(13, Math.round(metaFont * 0.92))}px sans-serif`;
    ctx.fillText(
      formatPackConversionSummary({
        packageUnitLabel: item.packageUnitLabel,
        conversionFactor: item.packageConversionFactor,
        baseUnit: item.unit,
      }),
      metaX,
      qrY + metaFont + 12,
      w - metaX - pad
    );
  } else {
    const aspect = codeImg.width / Math.max(1, codeImg.height);
    let drawH = imgMaxHeight;
    let drawW = drawH * aspect;
    if (drawW > imgMaxWidth) {
      drawW = imgMaxWidth;
      drawH = drawW / Math.max(0.1, aspect);
    }
    const drawX = (w - drawW) / 2;
    const drawY = imgTop + (imgMaxHeight - drawH) / 2;
    ctx.drawImage(codeImg, drawX, drawY, drawW, drawH);
  }

  // Footer: Unit / Pack size + Optional Rate
  const packSummary = formatPackConversionSummary({
    packageUnitLabel: item.packageUnitLabel,
    conversionFactor: item.packageConversionFactor,
    baseUnit: item.unit,
  });
  ctx.fillStyle = '#334155';
  ctx.font = `600 ${footerFont}px sans-serif`;
  ctx.fillText(`Pack: ${packSummary}`, pad, footerY, w * 0.65);

  if (includePrice && Number(item.currentItemRate || item.averageStockRate || 0) > 0) {
    const rate = Number(item.currentItemRate || item.averageStockRate || 0);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#0f172a';
    ctx.font = `700 ${footerFont}px monospace`;
    ctx.fillText(`${currencySymbol}${rate.toFixed(2)}/${item.unit}`, w - pad, footerY);
    ctx.textAlign = 'left';
  }

  return canvas.toDataURL('image/png');
}

/**
 * Exports either thermal individual pages OR multi-label A4 sheets as a print-ready PDF using jsPDF.
 */
export async function downloadBarcodeLabelsPdf(params: {
  labels: PrintableBarcodeLabelData[];
  preset: LabelPresetSpec;
  includePrice?: boolean;
}): Promise<void> {
  const { labels, preset, includePrice } = params;
  const expanded: Array<Omit<PrintableBarcodeLabelData, 'copies'>> = [];
  for (const entry of labels) {
    const count = Math.max(1, Math.min(200, Math.floor(entry.copies || 1)));
    for (let i = 0; i < count; i++) {
      expanded.push({
        item: entry.item,
        restaurantName: entry.restaurantName,
        currencySymbol: entry.currencySymbol,
        includePrice: entry.includePrice ?? includePrice,
      });
    }
  }
  if (expanded.length === 0) return;

  // Cache rendered PNGs per itemId
  const labelImageCache = new Map<string, string>();
  for (const entry of expanded) {
    if (!labelImageCache.has(entry.item.id)) {
      const png = await renderCompleteLabelPngDataUrl({
        item: entry.item,
        restaurantName: entry.restaurantName,
        currencySymbol: entry.currencySymbol,
        includePrice: entry.includePrice,
        widthMm: preset.widthMm,
        heightMm: preset.heightMm,
      });
      labelImageCache.set(entry.item.id, png);
    }
  }

  if (!preset.isA4Sheet) {
    const orientation = preset.widthMm >= preset.heightMm ? 'landscape' : 'portrait';
    const doc = new jsPDF({
      orientation,
      unit: 'mm',
      format: [preset.widthMm, preset.heightMm],
    });

    expanded.forEach((entry, idx) => {
      if (idx > 0) {
        doc.addPage([preset.widthMm, preset.heightMm], orientation);
      }
      const png = labelImageCache.get(entry.item.id);
      if (png) {
        doc.addImage(png, 'PNG', 0, 0, preset.widthMm, preset.heightMm);
      }
    });

    doc.save(`stoqo-labels-${preset.id.toLowerCase()}.pdf`);
    return;
  }

  // A4 multi-label sheet
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });
  const cols = preset.columns || 3;
  const rows = preset.rows || 8;
  const perPage = cols * rows;
  const pageWidth = 210;
  const pageHeight = 297;
  const gapX = 3;
  const gapY = 2.5;
  const totalGridW = cols * preset.widthMm + (cols - 1) * gapX;
  const totalGridH = rows * preset.heightMm + (rows - 1) * gapY;
  const marginX = Math.max(4, (pageWidth - totalGridW) / 2);
  const marginY = Math.max(6, (pageHeight - totalGridH) / 2);

  expanded.forEach((entry, idx) => {
    const slotOnPage = idx % perPage;
    if (idx > 0 && slotOnPage === 0) {
      doc.addPage('a4', 'portrait');
    }
    const row = Math.floor(slotOnPage / cols);
    const col = slotOnPage % cols;
    const x = marginX + col * (preset.widthMm + gapX);
    const y = marginY + row * (preset.heightMm + gapY);
    const png = labelImageCache.get(entry.item.id);
    if (png) {
      doc.addImage(png, 'PNG', x, y, preset.widthMm, preset.heightMm);
    }
  });

  doc.save(`stoqo-a4-barcode-sheet.pdf`);
}
