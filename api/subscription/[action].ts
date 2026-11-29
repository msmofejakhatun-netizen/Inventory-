import type { IncomingMessage, ServerResponse } from 'http';
import {
  createSubscriptionExpressApp,
  handleVercelNodeRequest,
} from '../../server/subscriptionCore.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const subscriptionApp = createSubscriptionExpressApp();

function normalizeSubscriptionUrl(rawUrl?: string): string {
  const url = rawUrl || '/';
  const queryIdx = url.indexOf('?');
  const pathname = queryIdx >= 0 ? url.slice(0, queryIdx) : url;
  const search = queryIdx >= 0 ? url.slice(queryIdx) : '';

  if (
    pathname.startsWith('/api/subscription/') ||
    pathname === '/api/subscription' ||
    pathname.startsWith('/subscription/') ||
    pathname === '/subscription'
  ) {
    return `${pathname}${search}`;
  }

  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return `/api/subscription${normalizedPath}${search}`;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const targetUrl = normalizeSubscriptionUrl(req.url);
  return handleVercelNodeRequest(subscriptionApp, req, res, targetUrl);
}
