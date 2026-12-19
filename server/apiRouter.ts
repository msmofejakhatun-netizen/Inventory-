import express, { Request, Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import { whatsappRouter } from '../whatsapp-server/index.js';
import {
  STOQO_PRO_MONTHLY_PLAN,
  fromFirestoreFields,
  createSubscriptionCore,
  type VerifiedAuthUser,
  type TenantEntitlementContext,
  type ApiRouterDependencies,
  type VerifiedWebhookSubscriptionUpdate,
} from './subscriptionCore.js';
import { createAdminCore } from './adminCore.js';
import { createProcurementCore } from './procurementCore.js';
import { createTeamCore } from './teamCore.js';

export {
  STOQO_PRO_MONTHLY_PLAN,
  fromFirestoreFields,
  type VerifiedAuthUser,
  type TenantEntitlementContext,
  type ApiRouterDependencies,
  type VerifiedWebhookSubscriptionUpdate,
};

// Lazy-load Gemini
function getGeminiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({ apiKey });
}

export function createApiRouter(deps: ApiRouterDependencies = {}) {
  const router = express.Router();

  router.use(
    express.json({
      limit: '30mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  // Dedicated WhatsApp Business API routes
  router.use('/whatsapp', whatsappRouter);

  // Shared server-authoritative subscription, trial entitlement, and Razorpay webhook routes
  const { subscriptionRouter, requireTenantPermission } = createSubscriptionCore(deps);
  router.use('/subscription', subscriptionRouter);

  // Secure Owner-Only STOQO Platform Admin routes
  const { adminRouter } = createAdminCore({
    fetchImpl: deps.fetchImpl,
    nowMs: deps.nowMs,
  });
  router.use('/admin', adminRouter);

  // Server-authoritative Purchase Order updates, locked bill enforcement, and audited bill corrections
  const { procurementRouter } = createProcurementCore({
    fetchImpl: deps.fetchImpl,
    nowMs: deps.nowMs,
  });
  router.use('/procurement', procurementRouter);

  // Server-authoritative Team Member Mobile OTP Verification & Restaurant Authorization routes
  const { teamRouter } = createTeamCore({
    fetchImpl: deps.fetchImpl,
    nowMs: deps.nowMs,
  });
  router.use('/team', teamRouter);

  // ============================================================================
  // PROTECTED AI ROUTES (ENFORCE AUTH + TENANT ISOLATION + RBAC + ENTITLEMENT)
  // ============================================================================
  router.post('/ai/assistant', requireTenantPermission('use_ai_assistant'), async (req: Request, res: Response) => {
    try {
      const { question, context } = req.body;
      if (!question || typeof question !== 'string') {
        return res.status(400).json({ error: 'Question is required' });
      }

      const ai = getGeminiClient();
      if (!ai) {
        return res.json({
          answer: `[AI Service offline or key not configured]. Based on your live system data: Total stock value is ₹${context?.totalStockValue ?? 0}, excess stock is ₹${context?.totalCashBlocked ?? 0}, and total vendor due is ₹${context?.totalVendorDue ?? 0}.`,
          basedOn: 'Live Firestore store snapshot',
        });
      }

      const prompt = `You are the executive AI Analyst for "STOQO" (Tagline: "Smart Stock. Smarter Business.").
You assist the Boss/Owner and Store Managers.
CRITICAL INTEGRITY RULES:
1. ONLY answer using the ACTUAL Firebase operational data provided in the context below.
2. NEVER invent mock purchases, fake transactions, hallucinated vendors, or imaginary stock levels.
3. You must end every response with a concise "Based on:" section listing the exact records, dates, and metrics consulted.
4. If there is insufficient data in the context to answer the question, state: "I don't have enough data to answer this accurately."

CURRENT RESTAURANT REAL DATA CONTEXT:
${JSON.stringify(context, null, 2)}

USER QUESTION:
"${question}"

Provide a concise, direct, professional response with the required "Based on:" section at the end.`;

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
      });

      const text = response.text || 'Unable to generate analysis at this time.';
      res.json({ answer: text });
    } catch (error) {
      console.error('AI assistant error:', error);
      res.status(500).json({
        error: 'Failed to process AI assistant request',
        details: error instanceof Error ? error.message : String(error),
      });
    }
  });

  router.post('/ai/daily-brief', requireTenantPermission('use_ai_assistant'), async (req: Request, res: Response) => {
    try {
      const { context } = req.body;
      const ai = getGeminiClient();

      if (!ai) {
        return res.json({
          brief: `Good Morning Boss\n\nStore Value: ₹${context?.totalStockValue ?? 0}\nExcess Stock: ₹${context?.totalCashBlocked ?? 0}\nVendor Due: ₹${context?.totalVendorDue ?? 0}\nPrice Hike Alerts: ${context?.priceHikesCount ?? 0}\nEmergency Issues: ${context?.emergencyIssuesCount ?? 0}\nHigh Wastage: ${context?.wastageCount ?? 0}\nRecommended Purchase Today: ₹${context?.recommendedPurchaseTotal ?? 0}`,
        });
      }

      const prompt = `Generate the executive "Good Morning Boss" daily brief for a restaurant owner based strictly on these actual Firebase metrics:
${JSON.stringify(context, null, 2)}

Follow this strict format:
Good Morning Boss

Store Value: ₹...
Excess Stock: ₹...
Vendor Due: ₹...
Price Hike Alerts: ...
Emergency Issues: ...
High Wastage: ...
Recommended Purchase Today: ₹...

Executive Insight: [2 short sentences analyzing priorities for today based ONLY on the above numbers. If any metric has zero records, say "No sufficient data available for this metric." Do not invent numbers.]`;

      const response = await ai.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: prompt,
      });

      res.json({ brief: response.text });
    } catch (error) {
      console.error('AI brief error:', error);
      res.status(500).json({ error: 'Failed to generate daily brief' });
    }
  });

  router.use((err: any, _req: Request, res: Response, next: express.NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }
    if (err?.type === 'entity.too.large' || err?.status === 413 || err?.statusCode === 413) {
      return res.status(413).json({
        ok: false,
        code: 'FILE_TOO_LARGE',
        error: 'Uploaded invoice exceeds the maximum request limit (20 MB max).',
      });
    }
    const status = Number(err?.status || err?.statusCode || 500);
    const safeStatus = status >= 400 && status < 600 ? status : 500;
    return res.status(safeStatus).json({
      ok: false,
      code: err?.code || (safeStatus === 400 ? 'BAD_REQUEST' : 'SERVER_ERROR'),
      error: err?.message || 'Unexpected server error while processing API request.',
    });
  });

  return router;
}

export const apiRouter = createApiRouter();
