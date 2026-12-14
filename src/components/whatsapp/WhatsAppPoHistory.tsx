import React, { useEffect, useState } from 'react';
import {
  Check,
  CheckCheck,
  Clock,
  AlertCircle,
  Send,
  RefreshCw,
  MessageSquare,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { collection, query, where, onSnapshot } from 'firebase/firestore';
import { db } from '../../firebase/config';
import { PurchaseOrder, WhatsAppMessageRecord } from '../../types';

interface Props {
  restaurantId: string;
  po?: PurchaseOrder;
  purchaseOrderId?: string;
  poNumber?: string;
  onResend?: (po: PurchaseOrder) => void;
  canResend?: boolean;
  isSending?: boolean;
}

export const WhatsAppPoHistory: React.FC<Props> = ({
  restaurantId,
  po,
  purchaseOrderId: propPurchaseOrderId,
  onResend,
  canResend = true,
  isSending = false,
}) => {
  const purchaseOrderId = po?.id || propPurchaseOrderId || '';
  const [messages, setMessages] = useState<WhatsAppMessageRecord[]>([]);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!restaurantId || !purchaseOrderId) return;

    const q = query(
      collection(db, 'restaurants', restaurantId, 'whatsappMessages'),
      where('purchaseOrderId', '==', purchaseOrderId)
    );

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const docs = snapshot.docs.map((d) => ({
          id: d.id,
          ...d.data(),
        })) as WhatsAppMessageRecord[];
        docs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        setMessages(docs);
      },
      (err) => {
        console.warn('WhatsApp history subscription note:', err);
      }
    );

    return () => unsubscribe();
  }, [restaurantId, purchaseOrderId]);

  if (messages.length === 0) return null;

  const latest = messages[0];

  const renderStatusBadge = (msg: WhatsAppMessageRecord) => {
    switch (msg.status) {
      case 'READ':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-sky-50 text-sky-700 border border-sky-200">
            <CheckCheck className="w-3.5 h-3.5 text-sky-600" /> Read
          </span>
        );
      case 'DELIVERED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
            <CheckCheck className="w-3.5 h-3.5 text-emerald-600" /> Delivered
          </span>
        );
      case 'SENT':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
            <Check className="w-3.5 h-3.5 text-emerald-600" /> Sent
          </span>
        );
      case 'SENDING':
      case 'QUEUED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
            <Clock className="w-3.5 h-3.5 text-amber-600" /> Sending
          </span>
        );
      case 'FAILED':
        return (
          <span
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-50 text-rose-700 border border-rose-200"
            title={msg.errorMessage || 'Message failed to deliver'}
          >
            <AlertCircle className="w-3.5 h-3.5 text-rose-600" /> Failed
          </span>
        );
      default:
        return null;
    }
  };

  const renderKindBadge = (msg: WhatsAppMessageRecord) => {
    if (msg.messageKind === 'UPDATED_PO') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-100 text-indigo-800 border border-indigo-200">
          Updated PO{msg.poRevisionTag ? ` (${msg.poRevisionTag})` : ''}
        </span>
      );
    }
    if (msg.messageKind === 'RESEND_PO') {
      return (
        <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold bg-slate-200 text-slate-700">
          Resent PO
        </span>
      );
    }
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800">
        Original PO
      </span>
    );
  };

  const formatTime = (iso?: string) => {
    if (!iso) return '';
    try {
      return new Date(iso).toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  };

  return (
    <div className="mt-3 pt-3 border-t border-slate-100 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="inline-flex items-center gap-1 text-slate-500 font-medium">
            <MessageSquare className="w-3.5 h-3.5 text-emerald-600" />
            WhatsApp ({messages.length}):
          </span>
          {renderKindBadge(latest)}
          {renderStatusBadge(latest)}
          {latest.sentAt && (
            <span className="text-slate-400 text-[11px]">{formatTime(latest.sentAt)}</span>
          )}
          {latest.status === 'FAILED' && latest.errorMessage && (
            <span className="text-rose-600 text-[11px] font-medium truncate max-w-xs">
              — {latest.errorMessage}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {messages.length > 1 && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-600 hover:text-slate-900 px-2 py-1 rounded hover:bg-slate-100"
            >
              {expanded ? (
                <>
                  Hide History <ChevronUp className="w-3 h-3" />
                </>
              ) : (
                <>
                  All {messages.length} Dispatches <ChevronDown className="w-3 h-3" />
                </>
              )}
            </button>
          )}

          {canResend && onResend && po && (
            <button
              type="button"
              disabled={isSending}
              onClick={() => onResend(po)}
              className="inline-flex items-center gap-1 text-xs font-semibold text-indigo-600 hover:text-indigo-800 px-2 py-1 rounded hover:bg-indigo-50 transition-colors disabled:opacity-50"
            >
              {latest.status === 'FAILED' ? (
                <>
                  <RefreshCw className={`w-3 h-3 ${isSending ? 'animate-spin' : ''}`} /> Retry Send
                </>
              ) : (
                <>
                  <Send className="w-3 h-3" /> Resend
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {expanded && messages.length > 1 && (
        <div className="bg-slate-50 border border-slate-200 rounded-xl p-2.5 space-y-2">
          <p className="text-[11px] font-bold text-slate-600 uppercase tracking-wide">
            WhatsApp Dispatch Log (Original &amp; Updated POs)
          </p>
          {messages.map((msg) => (
            <div
              key={msg.id}
              className="flex flex-wrap items-center justify-between gap-2 bg-white px-3 py-2 rounded-lg border border-slate-100 text-xs"
            >
              <div className="flex items-center gap-2 flex-wrap">
                {renderKindBadge(msg)}
                {renderStatusBadge(msg)}
                <span className="text-slate-500 text-[11px]">
                  To {msg.vendorPhone} • {formatTime(msg.sentAt || msg.createdAt)}
                </span>
                {msg.sentByName && (
                  <span className="text-slate-400 text-[11px]">by {msg.sentByName}</span>
                )}
              </div>
              {msg.status === 'FAILED' && msg.errorMessage && (
                <span className="text-[11px] text-rose-600 font-medium">{msg.errorMessage}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
