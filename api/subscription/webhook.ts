import type { IncomingMessage, ServerResponse } from 'http';
import {
  createSubscriptionExpressApp,
  handleVercelNodeRequest,
} from '../../server/subscriptionCore.js';

/**
 * Disable Vercel's automatic JSON body parsing so we always capture the exact
 * unmodified wire bytes required for Razorpay X-Razorpay-Signature HMAC-SHA256 verification.
 */
export const config = {
  api: {
    bodyParser: false,
  },
};

const subscriptionApp = createSubscriptionExpressApp();

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  return handleVercelNodeRequest(subscriptionApp, req, res, '/api/subscription/webhook');
}
