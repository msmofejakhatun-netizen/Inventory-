import type { IncomingMessage, ServerResponse } from 'http';
import { createAdminExpressApp } from '../../server/adminCore.js';
import { handleVercelNodeRequest } from '../../server/subscriptionCore.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const adminApp = createAdminExpressApp();

function normalizeAdminUrl(rawUrl?: string): string {
  const url = rawUrl || '/';
  const queryIdx = url.indexOf('?');
  const pathname = queryIdx >= 0 ? url.slice(0, queryIdx) : url;
  const search = queryIdx >= 0 ? url.slice(queryIdx) : '';

  if (
    pathname.startsWith('/api/admin/') ||
    pathname === '/api/admin' ||
    pathname.startsWith('/admin/') ||
    pathname === '/admin'
  ) {
    return `${pathname}${search}`;
  }

  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return `/api/admin${normalizedPath}${search}`;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const targetUrl = normalizeAdminUrl(req.url);
  return handleVercelNodeRequest(adminApp, req, res, targetUrl);
}
