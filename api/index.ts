import express from 'express';
import type { IncomingMessage, ServerResponse } from 'http';
import { apiRouter } from '../server/apiRouter.js';
import { handleVercelNodeRequest } from '../server/subscriptionCore.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const app = express();
app.use(
  express.json({
    limit: '30mb',
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use('/api', apiRouter);
app.use('/', apiRouter);

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  return handleVercelNodeRequest(app, req, res, undefined, 25 * 1024 * 1024);
}
