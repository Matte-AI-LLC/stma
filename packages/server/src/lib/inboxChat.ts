import { createHmac, timingSafeEqual } from 'node:crypto';
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from 'jose';
import type { Env } from '../env';
import { sha256hex } from './crypto';
import { isCanonicalUuid } from './ids';

export type Provider = 'slack' | 'teams';
export type ChatCommand = {
  provider: Provider; actor: string; event: string; confirm?: string; reply?: string;
};
export interface ChatReply {
  text: string;
  action?: { id: string; label: string; question: boolean };
}

const recent = (when: number) => Number.isFinite(when) && Math.abs(Date.now() - when) < 300000;
const slackActor = (team: string, user: unknown) => typeof user === 'string' && /^[UW][A-Z0-9]{5,32}$/.test(user) ? team + '/' + user : undefined;

// Verify the exact bytes before parsing either a slash command or a button.
// Never follow response_url or any other sender-provided callback.
export function slackRequest(config: NonNullable<Env['inboxSlack']>, raw: string, timestamp: string, signature: string): ChatCommand | undefined {
  if (!/^\d{10}$/.test(timestamp) || !recent(Number(timestamp) * 1000) || !/^v0=[0-9a-f]{64}$/.test(signature)) return;
  const expected = 'v0=' + createHmac('sha256', config.signingSecret).update('v0:' + timestamp + ':' + raw).digest('hex');
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return;
  const form = new URLSearchParams(raw);
  const event = sha256hex('slack/' + signature);
  if (!form.has('payload')) {
    if (form.get('team_id') !== config.teamId || form.get('command') !== '/stma' ||
        !/^D[A-Z0-9]+$/.test(form.get('channel_id') ?? '') || !['', 'inbox'].includes((form.get('text') ?? '').trim())) return;
    const actor = slackActor(config.teamId, form.get('user_id'));
    if (actor) return { provider: 'slack', actor, event };
    return;
  }
  const p = JSON.parse(form.get('payload')!);
  if (p?.type !== 'block_actions' || p.team?.id !== config.teamId || !/^D[A-Z0-9]+$/.test(p.channel?.id) ||
      !Array.isArray(p.actions) || p.actions.length !== 1) return;
  const action = p.actions[0];
  const actor = slackActor(config.teamId, p.user?.id);
  if (!actor || action?.action_id !== 'stma_confirm' || !isCanonicalUuid(action.value)) return;
  const reply = p.state?.values?.stma_answer?.reply?.value;
  return { provider: 'slack', actor, event, confirm: action.value, reply: typeof reply === 'string' ? reply : undefined };
}

type BotKey = JWK & { endorsements?: string[] };
let keys: { expires: number; list: BotKey[] } | undefined;
async function botKey(kid: string) {
  if (!keys || keys.expires < Date.now()) {
    // Microsoft Bot Connector public cloud trust root. Never resolve jku, iss
    // or serviceUrl from the unverified request.
    const response = await fetch('https://login.botframework.com/v1/.well-known/keys', {
      redirect: 'error', signal: AbortSignal.timeout(2200),
    });
    if (!response.ok) throw new Error('Bot signing keys unavailable');
    const doc = await response.json() as { keys: BotKey[] };
    if (!Array.isArray(doc.keys) || !doc.keys.length || doc.keys.length > 256) throw new Error('Invalid Bot keys');
    keys = { expires: Date.now() + 3600000, list: doc.keys };
  }
  const matching = keys.list.filter(k => k.kid === kid && k.kty === 'RSA' && (!k.use || k.use === 'sig') &&
    (!k.alg || k.alg === 'RS256') && (!k.endorsements?.length || k.endorsements.includes('msteams')));
  if (matching.length !== 1) throw new Error('Unsupported Bot signing key');
  return importJWK(matching[0], 'RS256');
}

export async function teamsRequest(config: NonNullable<Env['inboxTeams']>, raw: string, authorization: string): Promise<ChatCommand | undefined> {
  if (!authorization.startsWith('Bearer ')) return;
  const token = authorization.slice(7);
  const { kid, alg } = decodeProtectedHeader(token);
  if (!kid || alg !== 'RS256') return;
  const { payload } = await jwtVerify(token, await botKey(kid), {
    algorithms: ['RS256'], issuer: 'https://api.botframework.com', audience: config.appId,
    requiredClaims: ['exp', 'nbf', 'serviceurl'],
  });
  const p = JSON.parse(raw);
  if (p?.type !== 'invoke' || p.channelId !== 'msteams' ||
      p.channelData?.tenant?.id !== config.tenantId || p.conversation?.conversationType !== 'personal' ||
      typeof p.id !== 'string' || !p.id || typeof p.timestamp !== 'string' || !recent(Date.parse(p.timestamp)) ||
      !isCanonicalUuid(p.from?.aadObjectId) || typeof p.serviceUrl !== 'string' ||
      !p.serviceUrl.startsWith('https://') || p.serviceUrl !== payload.serviceurl ||
      p.value?.commandId !== 'inbox') return;
  const actor = config.tenantId + '/' + p.from.aadObjectId;
  const event = sha256hex('teams/' + actor + '/' + p.id);
  if (p.name === 'composeExtension/fetchTask') return { provider: 'teams', actor, event };
  const data = p.value?.data;
  if (p.name !== 'composeExtension/submitAction' || !isCanonicalUuid(data?.stma_confirm)) return;
  return { provider: 'teams', actor, event, confirm: data.stma_confirm, reply: typeof data.reply === 'string' ? data.reply : undefined };
}

export function chatResponse(provider: Provider, { text, action }: ChatReply) {
  if (provider === 'slack') {
    const plain = (s: string) => ({ type: 'plain_text', text: s });
    return { response_type: 'ephemeral', text, blocks: [
      { type: 'section', text: plain(text) },
      ...(action?.question ? [{ type: 'input', block_id: 'stma_answer', label: plain('Your reply'),
        element: { type: 'plain_text_input', action_id: 'reply', multiline: true, max_length: 3000 } }] : []),
      ...(action ? [{ type: 'actions', elements: [{ type: 'button', action_id: 'stma_confirm',
        text: plain(action.label), value: action.id, confirm: { title: plain('Confirm in STMA'),
          text: plain(text), confirm: plain(action.label), deny: plain('Cancel') } }] }] : []),
    ] };
  }
  return { task: { type: 'continue', value: {
    title: 'STMA inbox', height: 'medium', width: 'medium', card: {
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: { type: 'AdaptiveCard', version: '1.4',
        body: [{ type: 'TextBlock', text, wrap: true },
          ...(action?.question ? [{ type: 'Input.Text', id: 'reply', label: 'Your reply', isRequired: true,
            errorMessage: 'Enter an answer', maxLength: 4000, isMultiline: true }] : [])],
        actions: action ? [{ type: 'Action.Submit', title: action.label, data: { stma_confirm: action.id } }] : [],
      },
    },
  } } };
}
