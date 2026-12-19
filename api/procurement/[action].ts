import type { IncomingMessage, ServerResponse } from 'http';
import { createProcurementExpressApp } from '../../server/procurementCore.js';
import { handleVercelNodeRequest } from '../../server/subscriptionCore.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const procurementApp = createProcurementExpressApp();

function normalizeProcurementUrl(rawUrl?: string): string {
  const url = rawUrl || '/';
  const queryIdx = url.indexOf('?');
  const pathname = queryIdx >= 0 ? url.slice(0, queryIdx) : url;
  const search = queryIdx >= 0 ? url.slice(queryIdx) : '';

  if (
    pathname.startsWith('/api/procurement/') ||
    pathname === '/api/procurement' ||
    pathname.startsWith('/procurement/') ||
    pathname === '/procurement'
  ) {
    return `${pathname}${search}`;
  }

  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return `/api/procurement${normalizedPath}${search}`;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const targetUrl = normalizeProcurementUrl(req.url);
  const maxBodyBytes = targetUrl.includes('scan-invoice') ? 25 * 1024 * 1024 : 2 * 1024 * 1024;
  return handleVercelNodeRequest(procurementApp, req, res, targetUrl, maxBodyBytes);
}
