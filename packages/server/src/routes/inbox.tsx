import { Hono, type Context } from 'hono';
import { currentSessionId, loginRedirect } from '../auth/session';
import { alertAction, alertState, alertsAvailable } from '../domain/inboxPush';
import { alertClient, inboxWorker } from '../ui/inboxAlerts';
import { decideSource, ownerReviews, sourceDetail } from '../domain/sourceReviews';
import { hostedKnowledgeCapacityLimits } from '../domain/knowledge';
import { actionable, applyInboxDecision, inboxDetail, inboxKind, inboxList } from '../domain/approvalInbox';
import { chatLinks, pairChat, processChat, stageInChat, unpair } from '../domain/inboxChat';
import { chatResponse, slackRequest, teamsRequest } from '../lib/inboxChat';
import { isCanonicalUuid } from '../lib/ids';
import type { AppEnv } from '../types';
import { InboxChat, InboxFrame, InboxList, InboxReview, SourceReview } from '../ui/ApprovalInbox';
import { faviconSvg } from '../ui/assets';
import { inboxIcon } from '../ui/inboxIcon';

export const inboxRoutes = new Hono<AppEnv>();
const root = '/app/inbox';
const actorOf = (c: Context<AppEnv>) => {
  const user = c.get('user'), sessionId = currentSessionId(c);
  return user && sessionId ? { userId: user.id, sessionId } : null;
};

inboxRoutes.get('/app/inbox/worker.js', c => c.body(inboxWorker, 200, {
  'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': root,
}));
inboxRoutes.get('/app/inbox/alerts.js', c => c.body(alertClient, 200, {
  'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache',
}));

inboxRoutes.post('/app/inbox/alerts/:mode', async c => {
  const actor = actorOf(c);
  const env = c.get('env');
  if (!actor || c.req.header('origin') !== new URL(env.baseUrl).origin || c.req.header('sec-fetch-site') === 'cross-site' ||
    c.req.header('content-type')?.split(';')[0]?.trim() !== 'application/json') return c.notFound();
  c.header('Cache-Control', 'no-store');
  const data = await c.req.json().catch(() => null);
  if (data === null) return c.json({ ok: false }, 400);
  const result = await alertAction(c.get('db'), env, actor, 'alerts-' + c.req.param('mode'), data);
  return result ? c.json(result) : c.json({ ok: false }, 409);
});

inboxRoutes.get('/app/inbox/manifest.webmanifest', c => c.body(JSON.stringify({
  name: 'STMA approval inbox', short_name: 'STMA', id: root, start_url: root, scope: root,
  display: 'standalone', theme_color: '#fbfbf9', background_color: '#fbfbf9',
  icons: [
    { src: root + '/icon-192.svg', sizes: '192x192', type: 'image/svg+xml' },
    { src: root + '/icon-512.png', sizes: '512x512', type: 'image/png' },
  ],
}), 200, { 'Content-Type': 'application/manifest+json' }));
inboxRoutes.get('/app/inbox/icon-192.svg', c => c.body(faviconSvg.replace('<svg ', '<svg width="192" height="192" '), 200, { 'Content-Type': 'image/svg+xml' }));
inboxRoutes.get('/app/inbox/icon-512.png', c => c.body(inboxIcon, 200, { 'Content-Type': 'image/png' }));

const response = (c: Context<AppEnv>, message: string, status: 200 | 400 | 409 = 200) => c.html(
  <InboxFrame user={c.get('user')!.username}><h1>{status === 200 ? 'Approval inbox' : 'Review again'}</h1>
    <p role="status">{message}</p><a href={root} class="btn btn-primary">Return to inbox</a></InboxFrame>, status);
const stale = (c: Context<AppEnv>) => response(c, 'This item changed or is no longer available to you. Check the current decision in STMA.', 409);

inboxRoutes.get(root, async c => {
  const actor = actorOf(c);
  if (!actor) return loginRedirect(c);
  const tab = c.req.query('tab'), env = c.get('env');
  const list = await inboxList(c.get('db'), actor);
  const sources = inboxKind(tab) ? [] : await ownerReviews(c.get('db'), actor.userId);
  const enabled = await alertState(c.get('db'), actor);
  const providers = [...(env.inboxSlack ? ['slack'] : []), ...(env.inboxTeams ? ['teams'] : [])];
  const links = await chatLinks(c.get('db'), env, actor);
  return c.html(<InboxFrame user={c.get('user')!.username}>
    <InboxList list={list} sources={sources} tab={inboxKind(tab) ? tab : undefined} />
    {(alertsAvailable(env) || enabled) && <details id="alerts" class="ib-panel">
      <summary id="inbox-alert-label">Decision alerts · {enabled ? 'On' : 'Off'}</summary>
      <p>Get a private, generic notification for human help requests, source conflicts and deliveries ready for your review.
        Your browser's push service delivers it. Open Inbox to review or answer.</p>
      <p class="ib-meta">Only on this browser, until sign-out or up to 30 days. On iPhone and iPad, add Inbox to your Home Screen first.</p>
      <p role="status" id="inbox-alert-status">{enabled ? 'Expires by ' + enabled.toISOString() : ''}</p>
      <button id="inbox-alert-toggle" data-enabled={enabled ? 'yes' : 'no'} class="btn" type="button">
        {enabled ? 'Turn off alerts' : 'Enable alerts on this browser'}</button>
      <script defer src="/app/inbox/alerts.js"></script>
    </details>}
    <InboxChat links={links} providers={providers} />
  </InboxFrame>);
});

inboxRoutes.get('/app/inbox/source/:ref', async c => {
  const actor = actorOf(c);
  if (!actor) return loginRedirect(c);
  c.header('Cache-Control', 'no-store');
  const item = await sourceDetail(c.get('db'), actor.userId, c.req.param('ref'));
  if (!item) return c.req.query('from') === 'alert' ? stale(c) : c.notFound();
  return c.html(<InboxFrame user={c.get('user')!.username}><SourceReview item={item} /></InboxFrame>);
});

inboxRoutes.get('/app/inbox/:kind/:ref', async c => {
  const actor = actorOf(c);
  if (!actor) return loginRedirect(c);
  const { kind, ref } = c.req.param();
  if (!inboxKind(kind)) return c.notFound();
  const item = await inboxDetail(c.get('db'), actor, kind, ref);
  if (!item) return c.req.query('from') === 'alert' ? stale(c) : c.notFound();
  const links = await chatLinks(c.get('db'), c.get('env'), actor);
  return c.html(<InboxFrame user={c.get('user')!.username}><InboxReview item={item} links={links} /></InboxFrame>);
});

inboxRoutes.post('/app/inbox/:action', async c => {
  const actor = actorOf(c);
  if (!actor) return loginRedirect(c);
  const env = c.get('env'), db = c.get('db');
  if (c.req.header('origin') !== new URL(env.baseUrl).origin || c.req.header('sec-fetch-site') === 'cross-site') return c.notFound();
  const form = await c.req.parseBody({ all: true });
  const field = (key: string) => typeof form[key] === 'string' ? form[key] : '';
  switch (c.req.param('action')) {
    case 'decide-source': {
      if (!await decideSource(db, actor.userId, field('ref'), field('snapshot'), field('choice'),
        field('confirm') === 'yes', hostedKnowledgeCapacityLimits(env))) return stale(c);
      return c.redirect(root, 303);
    }
    case 'pair': {
      const paired = await pairChat(db, env, actor, field('code'));
      if (!paired) return response(c, 'Check the code in your own chat or request a fresh one.', 400);
      return c.redirect(root + '#chat', 303);
    }
    case 'unpair':
      await unpair(db, actor, field('id'));
      return c.redirect(root + '#chat', 303);
    case 'act': {
      const kind = field('kind'), ref = field('ref'), requestId = field('request_id');
      if (!inboxKind(kind) || !isCanonicalUuid(ref) || !isCanonicalUuid(requestId) ||
          (kind !== 'question' && field('reviewed') !== 'yes')) return stale(c);
      const item = await inboxDetail(db, actor, kind, ref);
      if (!item || !actionable(item) || item.snapshot !== field('snapshot')) return stale(c);
      const via = field('via');
      if (via !== 'browser') {
        if (!isCanonicalUuid(via)) return stale(c);
        const id = await stageInChat(db, env, actor, item, via);
        if (!id) return stale(c);
        return response(c, 'Still pending. Reopen the inbox command in your private chat within five minutes. Confirm only reference ' + id.slice(0, 8) + '.');
      }
      if (!await applyInboxDecision(db, env, actor, item, requestId, field('text'), 'web')) return stale(c);
      return c.redirect(root, 303);
    }
    default: return c.notFound();
  }
});

inboxRoutes.post('/api/hooks/inbox/:provider', async c => {
  c.header('Cache-Control', 'no-store');
  const env = c.get('env'), provider = c.req.param('provider');
  const raw = await c.req.text();
  const mime = c.req.header('content-type')?.split(';')[0].trim().toLowerCase();
  let cmd;
  try {
    if (provider === 'slack' && env.inboxSlack && mime === 'application/x-www-form-urlencoded') {
      cmd = slackRequest(env.inboxSlack, raw, c.req.header('x-slack-request-timestamp') ?? '', c.req.header('x-slack-signature') ?? '');
    } else if (provider === 'teams' && env.inboxTeams && mime === 'application/json') {
      cmd = await teamsRequest(env.inboxTeams, raw, c.req.header('authorization') ?? '');
    } else return c.notFound();
  } catch { return c.body(null, 403); }
  if (!cmd) return c.body(null, 403);
  const reply = await processChat(c.get('db'), env, cmd);
  return c.json(chatResponse(cmd.provider, reply));
});
