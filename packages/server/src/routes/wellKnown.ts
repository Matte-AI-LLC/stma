import { Hono } from 'hono';
import type { AppEnv } from '../types';

/**
 * Proofs that this host belongs to whoever submitted it to a directory
 * (2026-12-01). OpenAI's plugin portal hands the submitter a token and fetches
 * it back from `/.well-known/openai-apps-challenge`: only the exact token, as
 * plain text, nothing around it. The MCP Registry's own proof for stma.ai is a
 * DNS record, so it needs nothing here.
 */
export const wellKnownRoutes = new Hono<AppEnv>();

wellKnownRoutes.get('/.well-known/openai-apps-challenge', (c) => {
  const token = c.get('env').openaiAppsChallenge;
  if (!token) return c.text('Not found', 404);
  c.header('Cache-Control', 'no-store');
  return c.text(token);
});
