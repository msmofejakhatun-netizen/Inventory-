import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  History,
  Loader2,
  QrCode,
  ScanBarcode,
  Search,
  Tag,
  X,
} from 'lucide-react';
import type { ScanHistoryRecord, ScanTransactionType } from '../../types';
import { subscribeToScanHistory } from '../../services/restaurantService';
import { BARCODE_FORMAT_LABELS } from '../../utils/barcodeUtils';

interface ScanHistoryModalProps {
  isOpen: boolean;
  restaurantId: string;
  onClose: () => void;
}

const TX_TYPE_LABELS: Record<ScanTransactionType, string> = {
  STOCK_IN: 'Stock Inward',
  DEPT_ISSUE: 'Dept Issue',
  BARCODE_ASSIGNED: 'Barcode Assigned',
  BARCODE_UPDATED: 'Barcode Updated',
};

export const ScanHistoryModal: React.FC<ScanHistoryModalProps> = ({
  isOpen,
  restaurantId,
  onClose,
}) => {
  const [records, setRecords] = useState<ScanHistoryRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'ALL' | ScanTransactionType>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'SUCCESS' | 'FAILED'>('ALL');

  useEffect(() => {
    if (!isOpen || !restaurantId) return;
    setLoading(true);
    const unsubscribe = subscribeToScanHistory(
      restaurantId,
      (list) => {
        setRecords(list);
        setLoading(false);
      },
      300
    );
    return () => unsubscribe();
  }, [isOpen, restaurantId]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return records.filter((r) => {
      if (typeFilter !== 'ALL' && r.transactionType !== typeFilter) return false;
      if (statusFilter !== 'ALL' && r.transactionStatus !== statusFilter) return false;
      if (!q) return true;
      return (
        (r.itemName || '').toLowerCase().includes(q) ||
        (r.barcode || '').toLowerCase().includes(q) ||
        (r.scannedByName || '').toLowerCase().includes(q) ||
        (r.departmentName || '').toLowerCase().includes(q) ||
        (r.referenceNumber || '').toLowerCase().includes(q) ||
        (r.notes || '').toLowerCase().includes(q)
      );
    });
  }, [records, searchQuery, typeFilter, statusFilter]);

  if (!isOpen) return null;

  const formatTimestamp = (iso: string) => {
    try {
      const d = new Date(iso);
      return d.toLocaleString([], {
        day: '2-digit',
        month: 'short',
        year: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return iso;
    }
  };

  return (
    <div className="fixed inset-0 z-[80] bg-slate-950/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div className="bg-white w-full sm:max-w-5xl sm:rounded-2xl rounded-t-2xl shadow-2xl border border-stone-200 overflow-hidden flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-4 sm:px-6 py-4 bg-[#0D2149] text-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-white/10 flex items-center justify-center">
              <History className="w-5 h-5 text-[#FF5A1F]" />
            </div>
            <div>
              <h3 className="text-base sm:text-lg font-bold leading-tight">
                Barcode &amp; QR Scan History
              </h3>
              <p className="text-xs text-slate-300">
                Complete audit trail of stock inward scans, department issues, and barcode edits
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-300 hover:text-white hover:bg-white/10"
            aria-label="Close scan history modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Filters */}
        <div className="px-4 sm:px-6 py-3 bg-stone-50 border-b border-stone-200 flex flex-wrap items-center gap-2.5 shrink-0">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-stone-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search item, barcode, staff, department, reference..."
              className="w-full pl-9 pr-3 py-2 rounded-xl border border-stone-300 bg-white text-sm outline-none focus:ring-2 focus:ring-[#FF5A1F]/25"
            />
          </div>

          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value as 'ALL' | ScanTransactionType)}
            className="px-3 py-2 rounded-xl border border-stone-300 bg-white text-xs sm:text-sm font-semibold"
          >
            <option value="ALL">All Scan Types</option>
            <option value="STOCK_IN">Stock Inward</option>
            <option value="DEPT_ISSUE">Department Issue</option>
            <option value="BARCODE_ASSIGNED">Barcode Assigned</option>
            <option value="BARCODE_UPDATED">Barcode Updated</option>
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'ALL' | 'SUCCESS' | 'FAILED')}
            className="px-3 py-2 rounded-xl border border-stone-300 bg-white text-xs sm:text-sm font-semibold"
          >
            <option value="ALL">All Status</option>
            <option value="SUCCESS">Success Only</option>
            <option value="FAILED">Errors / Failed</option>
          </select>

          <span className="text-xs font-bold text-stone-500 ml-auto">
            {filtered.length} {filtered.length === 1 ? 'scan' : 'scans'}
          </span>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6">
          {loading ? (
            <div className="py-16 flex flex-col items-center justify-center gap-2 text-stone-500 text-sm">
              <Loader2 className="w-6 h-6 animate-spin text-[#FF5A1F]" />
              <span>Loading scan history...</span>
            </div>
          ) : filtered.length === 0 ? (
            <div className="py-16 text-center space-y-2">
              <ScanBarcode className="w-10 h-10 text-stone-300 mx-auto" />
              <p className="text-sm font-bold text-stone-700">No scan logs match your filter</p>
              <p className="text-xs text-stone-500">
                Scans from Current Stock, Purchase Inward, and Department Issued will appear here
                automatically.
              </p>
            </div>
          ) : (
            <>
              {/* Desktop Table */}
              <div className="hidden md:block overflow-x-auto border border-stone-200 rounded-xl">
                <table className="w-full text-left border-collapse">
                  <thead className="bg-stone-50 border-b border-stone-200 text-[11px] uppercase tracking-wider text-stone-500">
                    <tr>
                      <th className="px-3.5 py-2.5 font-bold">Date &amp; Time</th>
                      <th className="px-3.5 py-2.5 font-bold">Item &amp; Barcode</th>
                      <th className="px-3.5 py-2.5 font-bold">Type</th>
                      <th className="px-3.5 py-2.5 font-bold">Scanned &rarr; Stock</th>
                      <th className="px-3.5 py-2.5 font-bold">Department / Ref</th>
                      <th className="px-3.5 py-2.5 font-bold">Scanned By</th>
                      <th className="px-3.5 py-2.5 font-bold">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100 text-xs">
                    {filtered.map((r) => (
                      <tr key={r.id} className="hover:bg-stone-50/70">
                        <td className="px-3.5 py-2.5 whitespace-nowrap text-stone-600 font-medium">
                          {formatTimestamp(r.createdAt)}
                        </td>
                        <td className="px-3.5 py-2.5">
                          <div className="font-bold text-stone-900">{r.itemName}</div>
                          <div className="flex items-center gap-1.5 mt-0.5 text-[11px] font-mono text-stone-500">
                            {r.barcodeFormat === 'QR' ? (
                              <QrCode className="w-3 h-3 text-emerald-600 shrink-0" />
                            ) : (
                              <ScanBarcode className="w-3 h-3 text-indigo-600 shrink-0" />
                            )}
                            <span className="truncate max-w-[180px]">{r.barcode}</span>
                            <span className="px-1.5 py-0.5 rounded bg-stone-100 text-stone-600 font-sans font-semibold text-[10px]">
                              {BARCODE_FORMAT_LABELS[r.barcodeFormat] || r.barcodeFormat}
                            </span>
                          </div>
                        </td>
                        <td className="px-3.5 py-2.5 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-bold text-[11px] ${
                              r.transactionType === 'STOCK_IN'
                                ? 'bg-emerald-50 text-emerald-700'
                                : r.transactionType === 'DEPT_ISSUE'
                                ? 'bg-orange-50 text-orange-700'
                                : 'bg-indigo-50 text-indigo-700'
                            }`}
                          >
                            {r.transactionType === 'STOCK_IN' && (
                              <ArrowDownLeft className="w-3 h-3" />
                            )}
                            {r.transactionType === 'DEPT_ISSUE' && (
                              <ArrowUpRight className="w-3 h-3" />
                            )}
                            {(r.transactionType === 'BARCODE_ASSIGNED' ||
                              r.transactionType === 'BARCODE_UPDATED') && (
                              <Tag className="w-3 h-3" />
                            )}
                            {TX_TYPE_LABELS[r.transactionType] || r.transactionType}
                          </span>
                        </td>
                        <td className="px-3.5 py-2.5">
                          <div className="font-bold text-stone-900">
                            {r.convertedStockQuantity} {r.stockUnit}
                          </div>
                          <div className="text-[11px] text-stone-500">
                            {r.scannedQuantity} {r.packageUnitLabel} &times; {r.conversionFactor}
                          </div>
                        </td>
                        <td className="px-3.5 py-2.5">
                          {r.departmentName ? (
                            <div className="font-semibold text-stone-800">{r.departmentName}</div>
                          ) : (
                            <div className="text-stone-400">—</div>
                          )}
                          {r.referenceNumber && (
                            <div className="text-[11px] font-mono text-stone-500">
                              {r.referenceNumber}
                            </div>
                          )}
                        </td>
                        <td className="px-3.5 py-2.5">
                          <div className="font-semibold text-stone-800">{r.scannedByName}</div>
                          {r.scannedByRole && (
                            <div className="text-[10px] font-bold uppercase text-stone-400">
                              {r.scannedByRole.replace('_', ' ')}
                            </div>
                          )}
                        </td>
                        <td className="px-3.5 py-2.5">
                          {r.transactionStatus === 'SUCCESS' ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-700 font-bold text-[11px]">
                              <CheckCircle2 className="w-3 h-3" />
                              Success
                            </span>
                          ) : (
                            <span
                              title={r.notes || 'Failed scan'}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-red-50 text-red-700 font-bold text-[11px]"
                            >
                              <AlertTriangle className="w-3 h-3" />
                              Failed
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Mobile Cards */}
              <div className="md:hidden space-y-2.5">
                {filtered.map((r) => (
                  <div
                    key={r.id}
                    className="p-3 rounded-xl border border-stone-200 bg-white space-y-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-bold text-sm text-stone-900 truncate">{r.itemName}</div>
                        <div className="text-[11px] font-mono text-stone-500 truncate">
                          {r.barcode} ({BARCODE_FORMAT_LABELS[r.barcodeFormat] || r.barcodeFormat})
                        </div>
                      </div>
                      <span
                        className={`shrink-0 px-2 py-0.5 rounded-md text-[10px] font-bold ${
                          r.transactionStatus === 'SUCCESS'
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-red-50 text-red-700'
                        }`}
                      >
                        {r.transactionStatus}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-stone-600 pt-1 border-t border-stone-100">
                      <span className="font-bold text-stone-900">
                        {r.scannedQuantity} {r.packageUnitLabel} &rarr; {r.convertedStockQuantity}{' '}
                        {r.stockUnit}
                      </span>
                      <span>{TX_TYPE_LABELS[r.transactionType]}</span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-stone-500">
                      <span>
                        {r.departmentName ? `${r.departmentName} • ` : ''}
                        {r.scannedByName}
                      </span>
                      <span>{formatTimestamp(r.createdAt)}</span>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
