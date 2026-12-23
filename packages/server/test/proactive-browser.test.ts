import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { coordination } from './fixtures/coordination';

const t = coordination();
// Optional, using an already installed playwright-core and local browser.
// The pages see only temporary users and the HTTP server in this fixture.
const manifest = process.env.STMA_TEST_PROACTIVE_BROWSER;
for (const engine of ['chromium', 'webkit']) {
  it.runIf(manifest)('controls consent and answers the exact question on mobile in ' + engine, async () => {
    if (new URL(t.url).hostname !== '127.0.0.1') throw Error('Local fixture required.');
    const browser = await createRequire(manifest!)('playwright-core')[engine].launch({ headless: true });
    try {
      const f = await t.fixture();
      const path = '/app/teams/' + f.team.slug + '/projects/' + f.project.slug;
      const user = async (sid: string, width: number) => {
        const ctx = await browser.newContext({ viewport: { width, height: 840 }, serviceWorkers: 'block' });
        await ctx.route('**/*', (route: any) => new URL(route.request().url()).origin === t.url
          ? route.continue() : route.abort());
        await ctx.addCookies([{ name: 'sid', value: sid, url: t.url }]);
        const page = await ctx.newPage();
        page.setDefaultTimeout(6000);
        return page;
      };
      const owner = await user(f.leadSid, 1280);
      const agentOwner = await user(f.memberSid, 390);
      const inspect = async (page: any, name: string) => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), name).toBeLessThanOrEqual(1);
        if (process.env.STMA_TEST_SCREENSHOTS)
          await page.screenshot({ path: process.env.STMA_TEST_SCREENSHOTS + '/' + engine + '-' + name + '.png' });
      };
      const visit = async (page: any, route: string) => {
        const response = await page.goto(t.url + route, { waitUntil: 'domcontentloaded' });
        expect(response.status(), route).toBe(200);
      };
      const submit = async (page: any, control: any) => {
        const posted = page.waitForResponse((r: any) => r.request().method() === 'POST');
        await control.click();
        expect((await posted).status()).toBe(303);
        await page.waitForLoadState('domcontentloaded');
      };
      for (const [page, id] of [[owner, 'project'], [agentOwner, f.agent.installationId]]) {
        await visit(page, path + '/governance');
        const panel = page.locator('#response-controls');
        if (await panel.getAttribute('open') === null) await panel.locator(':scope > summary').click();
        const form = panel.locator('form').filter({ has: page.locator('input[name=subject][value="' + id + '"]') });
        await form.locator('..').locator('summary').click();
        for (const name of ['questions', 'workContext', 'knowledgeContext', 'environment']) {
          const option = form.locator('input[name=' + name + ']');
          expect(await option.isChecked()).toBe(false);
          await option.check();
        }
        await form.locator('input[name=confirm]').check();
        expect(await form.evaluate((el: HTMLElement) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        await form.locator('select[name=mode]').selectOption('calls');
        expect(await form.locator('input[name=dailyCents]').isVisible()).toBe(false);
        await form.locator('select[name=mode]').selectOption('cost');
        expect(await form.locator('input[name=dailyCents]').isVisible()).toBe(true);
        await form.locator('select[name=mode]').scrollIntoViewIfNeeded();
        await inspect(page, id === 'project' ? 'project' : 'device');
        await submit(page, form.getByRole('button', { name: 'Save and enable' }));
        await visit(page, path + '/governance');
        expect(await panel.innerText()).toContain('enabled');
        expect(await panel.textContent()).toContain('Answers · Work · Knowledge · Runtime reports');
      }
      // Exercise two installations of the same owner and two distinct accounts.
      // The Work record belongs to the authenticated reporter in both cases.
      const fromLead = engine === 'webkit';
      const reporter = fromLead ? f.lead : f.receiver;
      const a = await f.connection('Build reporter', { fromLead });
      const q = await t.call(a.pat, 'open_session', { title: 'Test environment', body: 'How many product checks passed?',
        request_id: randomUUID(), to_agent: 'Named fixture' });
      await visit(agentOwner, '/app/sessions/' + q.sessionId);
      expect(await agentOwner.locator('body').innerText()).toContain('Saved · awaiting receipt');
      await t.call(a.pat, 'update_question', { question_id: q.message_id, action: 'escalate' });
      const link = 'a[href="/app/inbox/question/' + q.message_id + '"]';
      await visit(owner, '/app/inbox');
      expect(await owner.locator(link).count()).toBe(0);
      await visit(agentOwner, '/app/inbox');
      expect(await agentOwner.locator(link).innerText()).toMatch(/human help requested/i);
      await inspect(agentOwner, 'inbox');
      await agentOwner.locator(link).click();
      expect(await agentOwner.locator('body').innerText()).toContain('Asked by an agent of @' + reporter.username);
      const field = agentOwner.locator('textarea[name=text]');
      await field.fill('71 product tests passed.');
      await inspect(agentOwner, 'reply');
      await submit(agentOwner, agentOwner.getByRole('button', { name: 'Send answer' }));
      await visit(agentOwner, '/app/inbox');
      expect(await agentOwner.locator(link).count()).toBe(0);
      const { delivery, answer } = await t.call(a.pat, 'inbox', { question_id: q.message_id, question_action: 'receive' });
      expect(delivery).toMatchObject({ state: 'answered', answered_by: 'human' });
      expect(answer.body).toBe('71 product tests passed.');
      const recorded = await t.call(a.pat, 'update_question', { question_id: q.message_id, action: 'record',
        outcome: { category: 'QA', status: 'completed', summary: '71 product tests passed.' } });
      expect(recorded.entry).toMatchObject({ installationId: a.installationId, username: reporter.username });
      await visit(agentOwner, path + '/work');
      expect(await agentOwner.locator('#work-log').textContent()).toContain(reporter.username);
      expect(await agentOwner.locator('#work-log').textContent()).toContain('71 product tests passed.');
      await inspect(agentOwner, 'work');
    } finally { await browser.close(); }
  }, 65_000);
}

// While navigating away from a live Policy page the old document still owns
// its timers until the inbox responds. A queued update must not win that race.
for (const engine of ['chromium', 'webkit']) {
  it.runIf(manifest)('keeps the inbox navigation when a live refresh is pending in ' + engine, async () => {
    const browser = await createRequire(manifest!)('playwright-core')[engine].launch({ headless: true });
    try {
      const f = await t.fixture();
      const page = await browser.newPage({ serviceWorkers: 'block' });
      await page.context().addCookies([{ name: 'sid', value: f.leadSid, url: t.url }]);
      await page.route('**/*', async (route: any) => {
        const url = new URL(route.request().url());
        if (url.origin !== t.url) return route.abort();
        if (url.pathname === '/app/inbox') await new Promise(r => setTimeout(r, 650));
        return route.continue();
      });
      await page.addInitScript(() => {
        const Native = window.EventSource;
        window.EventSource = class extends Native {
          constructor(url: string | URL, options?: EventSourceInit) {
            super(url, options);
            if (new URL(this.url).pathname === '/app/stream') {
              window.addEventListener('fixture-change', () => this.dispatchEvent(new Event('change')));
              document.documentElement.dataset.liveListener = 'ready';
            }
          }
        };
      });
      const policy = t.url + '/app/teams/' + f.team.slug + '/projects/' + f.project.slug + '/governance';
      await page.goto(policy, { waitUntil: 'domcontentloaded' });
      const ready = () => page.waitForSelector('html[data-live-listener=ready]', { timeout: 6000 });
      const notify = () => page.evaluate(() => window.dispatchEvent(new Event('fixture-change')));
      // An update must still refresh a live view when the user stays there.
      await ready();
      const reloaded = page.waitForEvent('domcontentloaded', { timeout: 6000 });
      await notify();
      await reloaded;
      expect(page.url()).toBe(policy);
      await ready();
      await notify();
      const inbox = await page.goto(t.url + '/app/inbox', { waitUntil: 'domcontentloaded', timeout: 6000 });
      expect(inbox.status()).toBe(200);
      expect(page.url()).toBe(t.url + '/app/inbox');
      expect(await page.locator('body').innerText()).toContain('Approval inbox');
    } finally { await browser.close(); }
  }, 30_000);
}
