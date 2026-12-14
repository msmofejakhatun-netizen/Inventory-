import type { IncomingMessage, ServerResponse } from 'http';
import { createTeamExpressApp } from '../../server/teamCore.js';
import { handleVercelNodeRequest } from '../../server/subscriptionCore.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const teamApp = createTeamExpressApp();

function normalizeTeamUrl(rawUrl?: string): string {
  const url = rawUrl || '/';
  const queryIdx = url.indexOf('?');
  const pathname = queryIdx >= 0 ? url.slice(0, queryIdx) : url;
  const search = queryIdx >= 0 ? url.slice(queryIdx) : '';

  if (
    pathname.startsWith('/api/team/') ||
    pathname === '/api/team' ||
    pathname.startsWith('/team/') ||
    pathname === '/team'
  ) {
    return `${pathname}${search}`;
  }

  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return `/api/team${normalizedPath}${search}`;
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  const targetUrl = normalizeTeamUrl(req.url);
  return handleVercelNodeRequest(teamApp, req, res, targetUrl);
}
