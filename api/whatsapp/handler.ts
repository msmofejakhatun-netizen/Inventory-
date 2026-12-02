import express from 'express';
import type { IncomingMessage, ServerResponse } from 'http';
import { whatsappRouter } from '../../whatsapp-server/routes.js';
import { handleVercelNodeRequest } from '../../server/subscriptionCore.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const whatsappApp = express();
whatsappApp.use(
  express.json({
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
whatsappApp.use('/api/whatsapp', whatsappRouter);
whatsappApp.use('/whatsapp', whatsappRouter);
whatsappApp.use('/', whatsappRouter);

function normalizeWhatsAppUrl(rawUrl?: string): string {
  const url = rawUrl || '/';
  const parsed = new URL(url, 'http://localhost');
  const capturedPath = parsed.searchParams.get('__wa_path');
  if (capturedPath !== null) {
    parsed.searchParams.delete('__wa_path');
  }

  const remainingSearch = parsed.searchParams.toString();
  const search = remainingSearch ? `?${remainingSearch}` : '';
  let pathname = parsed.pathname || '/';

  // When Vercel rewrites /api/whatsapp/(.*) -> /api/whatsapp/handler?__wa_path=$1
  if (
    (pathname === '/api/whatsapp/handler' || pathname === '/whatsapp/handler' || pathname === '/handler') &&
    capturedPath
  ) {
    const cleanSubpath = capturedPath.replace(/^\/+/, '');
    if (!cleanSubpath.includes('..')) {
      return `/api/whatsapp/${cleanSubpath}${search}`;
    }
  }

  if (
    pathname.startsWith('/api/whatsapp/') ||
    pathname === '/api/whatsapp' ||
    pathname.startsWith('/whatsapp/') ||
    pathname === '/whatsapp'
  ) {
    return `${pathname}${search}`;
  }

  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return `/api/whatsapp${normalizedPath}${search}`;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const targetUrl = normalizeWhatsAppUrl(req.url);
  return handleVercelNodeRequest(whatsappApp, req, res, targetUrl);
}
