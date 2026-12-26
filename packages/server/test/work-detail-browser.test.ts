import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { createWork, updateWork } from '../src/domain/work';
import { submitDelivery } from '../src/domain/workEvidence';
import { coordination, repo } from './fixtures/coordination';

const t = coordination();
async function readyWork() {
  const f = await t.fixture();
  const checks = ['Status updates', 'Order page', 'Notifications', 'Carrier pilot', 'Retry handling', 'Optional notes'];
  const created = await createWork(t.db, f.human, {
    request_id: randomUUID(), project: f.project.id, owner: f.lead.username, acceptor: f.lead.username,
    contract: { title: 'Verify shipment tracking after a carrier update', goal: 'Check parcel status in the shipment view.', artifact_kind: 'document' },
    criteria: checks.map((text, i) => ({ id: 'check-' + (i + 1), text, required: i < 5, evidence_kinds: ['agent_report'] })),
  });
  assert.ok(!('error' in created));
  const ready = await updateWork(t.db, f.human, {
    request_id: randomUUID(), work_id: created.work_id, expected_version: created.version, operation: 'transition', payload: { to: 'ready' },
  });
  assert.ok(!('error' in ready));
  const base = '/app/teams/' + f.team.slug + '/projects/' + f.project.slug + '/work/';
  return { ...f, path: base + created.key, base, created, ready, checks };
}
async function delivery() {
  const f = await readyWork();
  const { created, ready, checks } = f;
  const run = await t.call(f.agent.pat, 'start_run', { request_id: randomUUID(), repository_identity: repo,
    work_id: created.work_id, expected_spec_revision: ready.spec_revision, branch: 'main' });
  const work = await t.call(f.agent.pat, 'get_work', { work_id: created.work_id });
  await t.call(f.agent.pat, 'submit_work', {
    request_id: randomUUID(), work_id: created.work_id, expected_version: work.version, spec_revision: ready.spec_revision,
    run_id: run.runId, generation: run.generation,
    artifacts: [{ kind: 'file', name: 'tracking.md', sha256: 'a'.repeat(64) }],
    note: 'Status changes now appear on the order page. The retry test passed with a delayed carrier response.',
    evidence: checks.slice(0, 5).map((_, i) => ({
      criterion_id: 'check-' + (i + 1), source_kind: 'agent_report', source_ref: 'tracking.md',
      assertion: i === 3 ? 'inconclusive' : 'pass',
      excerpt: i === 3 ? 'The carrier pilot needs a second shipment to confirm the delivery time.' : 'The sample passed.',
    })),
  });
  return f;
}

it('renders unique, described help buttons with native targets and keeps the next step outside the tip', async () => {
  const f = await readyWork();
  const html = await (await t.browser(f.leadSid, f.path)).text();
  const tips = [...html.matchAll(/<button type="button" aria-label="About ([^"]+)" aria-describedby="([^"]+)" popovertarget="([^"]+)"/g)];
  expect(tips.map(m => m[1])).toEqual(expect.arrayContaining([
    'Agent context', 'Next step', 'Criteria and readiness', 'Agents and runs', 'Delivery review',
    'Handoff and continuation', 'Timeline', 'Contract', 'Blockers and dependencies', 'Assign agent',
  ]));
  expect(new Set(tips.map(m => m[2])).size).toBe(tips.length);
  for (const [, , id, target] of tips) {
    expect(id).toBe(target);
    expect(html.split(`role="tooltip" id="${id}"`)).toHaveLength(2);
  }
  const withoutHelp = html.replace(/<span class="section-tip"[^>]*>[\s\S]*?<\/span>/g, '');
  expect(withoutHelp).not.toContain('An assignment goes to one agent');
  expect(withoutHelp).toContain('No agent assigned.');
  expect(withoutHelp).toContain('href="#assign-card"');
  expect(withoutHelp).toContain('contract revision 1');
  expect(html).not.toContain('Start here');
});

it('summarizes only required checks, preserves the evidence source and limits the decision to its reviewer', async () => {
  const f = await delivery();
  const html = await (await t.browser(f.leadSid, f.path)).text();
  const summary = html.split('id="overview"')[1]!.split('id="details"')[0]!;
  expect(summary).toContain('4 of 5');
  expect(summary).toContain('check-4');
  expect(summary).toContain('second shipment');
  expect(summary).not.toContain('Optional notes');
  expect(html).toContain('data-accept-locked="Evidence needed"');
  expect(html).toContain('value="request_changes"');
  expect(html).not.toContain('name="decision" value="accept"');
  const member = await (await t.browser(f.memberSid, f.path)).text();
  expect(member).not.toContain('id="decision-card"');
  expect(member).not.toContain('Actions → Request changes');
});

it('starts nested pages with a scoped parent link, even when opened directly', async () => {
  const f = await readyWork();
  const project = f.base.slice(0, -'/work/'.length);
  const paths = [
    ['/app/agents?team=' + f.team.slug + '&project=' + f.project.slug, project],
    [project + '/agents', project],
    [project + '/connections', project + '/agents'],
    [project + '/notes', project],
    [project + '/governance', project],
    [project + '/work/new', project + '/work'],
    [f.path, project + '/work'],
    [project, '/app/teams/' + f.team.slug + '/projects'],
    ['/app/teams/' + f.team.slug + '/projects', '/app/teams/' + f.team.slug],
  ] as const;
  for (const [path, parent] of paths) {
    const response = await t.browser(f.leadSid, path + (path.includes('?') ? '&' : '?') + 'return_to=https://example.org');
    expect(response.status, path).toBe(200);
    const html = await response.text();
    expect(html.match(/class="path-back"/g), path).toHaveLength(1);
    expect(html, path).toContain('<div class="page-path"><a class="path-back" href="' + parent + '" aria-label="Back to ');
    expect(html.indexOf('class="path-back"'), path).toBeLessThan(html.indexOf('aria-label="Breadcrumb"'));
  }
});

// Optional, same local Playwright setup as proactive-browser. The server and
// every user, agent and work item in these tests are disposable fixtures.
const manifest = process.env.STMA_TEST_WORK_BROWSER;

async function workBrowser(engine: string) {
  assert.equal(new URL(t.url).hostname, '127.0.0.1');
  const browser = await createRequire(manifest!)('playwright-core')[engine].launch({ headless: true });
  const errors: string[] = [];
  async function visit(sid: string, width: number, path: string, javaScriptEnabled = true, hasTouch = false) {
    const ctx = await browser.newContext({ viewport: { width, height: 850 }, javaScriptEnabled, hasTouch, serviceWorkers: 'block' });
    await ctx.route('**/*', (route: any) => new URL(route.request().url()).origin === t.url ? route.continue() : route.abort());
    await ctx.addCookies([{ name: 'sid', value: sid, url: t.url }]);
    const page = await ctx.newPage();
    page.on('pageerror', (error: Error) => errors.push(error.message));
    page.setDefaultTimeout(5000);
    const response = await page.goto(t.url + path);
    expect(response.status()).toBe(200);
    return page;
  }
  async function inspect(page: any, name: string) {
    if (process.env.STMA_TEST_SCREENSHOTS)
      await page.screenshot({ path: process.env.STMA_TEST_SCREENSHOTS + '/' + engine + '-' + name + '.png' });
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), name).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => {
      const dialog = document.querySelector('dialog.wk-pop[open]');
      return dialog ? dialog.scrollWidth - dialog.clientWidth : 0;
    }), name).toBeLessThanOrEqual(1);
  }
  return { browser, errors, visit, inspect };
}

const choice = (page: any, name: string) => page.locator('.wk-choices').getByRole('button', { name, exact: true });
const info = (page: any, name: string) => page.getByRole('button', { name: 'About ' + name, exact: true });
const tooltip = (page: any) => page.locator('.section-tip:visible');
async function visibleTip(page: any, text: string) {
  const tip = tooltip(page);
  await tip.waitFor();
  expect(await tip.innerText()).toContain(text);
  expect(await tip.evaluate((el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
      el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  })).toBe(true);
}

for (const engine of ['chromium', 'webkit']) {
  it.runIf(manifest)('returns to the actual map and Work view without creating a back loop in ' + engine, async () => {
    const { browser, visit, inspect, errors } = await workBrowser(engine);
    try {
      const f = await readyWork();
      const project = f.base.slice(0, -'/work/'.length);
      const map = '/app/agents?team=' + f.team.slug + '&project=' + f.project.slug + '&tab=identities&only=critical';
      const page = await visit(f.leadSid, 1280, map + '&q=private&return_to=https://example.org#connect');
      const back = page.locator('.path-back');
      const target = async () => back.evaluate((a: HTMLAnchorElement) => a.href);
      const go = async (link: any, destination: string) => {
        await Promise.all([page.waitForURL(t.url + destination), link.click()]);
      };
      expect(await target()).toBe(t.url + project);
      await inspect(page, 'map-parent');
      await go(page.locator('.headacts [data-back-source]'), project + '/agents');
      expect(await target()).toBe(t.url + map);
      expect(await back.getAttribute('aria-label')).toBe('Back to Live agent map');
      expect(await page.locator('.headacts [data-back-source]').isVisible()).toBe(false);
      expect(await page.evaluate(() => JSON.stringify(history.state))).not.toContain('private');
      await page.reload();
      expect(await target()).toBe(t.url + map);
      await inspect(page, 'roster-via-map');
      await go(page.locator('.headacts a[href*="/connections"]'), project + '/connections');
      expect(await target()).toBe(t.url + project + '/agents');
      await go(back, project + '/agents');
      expect(await target()).toBe(t.url + map);
      await back.focus();
      await Promise.all([page.waitForURL(t.url + map), page.keyboard.press('Enter')]);
      expect(await target()).toBe(t.url + project);
      await page.setViewportSize({ width: 390, height: 844 });
      await inspect(page, 'mobile-map');
      await go(page.locator('.headacts a[href$="/sessions"]'), project + '/sessions');
      expect(await target()).toBe(t.url + map);
      await go(back, map);
      expect(await target()).toBe(t.url + project);

      const board = project + '/work?tab=board&archived=1';
      await page.goto(t.url + board);
      await go(page.locator('.wk-board h3 a[href="' + f.path + '"]'), f.path);
      expect(await target()).toBe(t.url + board);
      expect(await back.textContent()).toBe('Board');
      await page.locator('.wk-views a[href="#details"]').click();
      await inspect(page, 'mobile-work-back');
      await go(page.locator('a[href="' + project + '/notes"]').first(), project + '/notes');
      expect(await target()).toBe(t.url + f.path + '#details');
      await go(back, f.path + '#details');
      expect(await target()).toBe(t.url + board);
      await go(back, board);
      expect(await target()).toBe(t.url + project);
      const queue = '/app/teams/' + f.team.slug + '/work?page=2';
      await page.goto(t.url + queue);
      await go(page.locator('a[href="' + f.path + '"]').first(), f.path);
      expect(await target()).toBe(t.url + queue);
      expect(await back.textContent()).toBe('Work queue');
      await inspect(page, 'mobile-queue-return');
      await go(back, queue);
      // Untrusted or stale state cannot choose another project or a different origin.
      await page.goto(t.url + project + '/notes');
      for (const url of ['https://example.org' + f.path, project + '-other/work/WORK-1', project + '/work/new']) {
        await page.evaluate((value: string) => history.replaceState({ stmaTrail: [value] }, ''), url);
        await page.reload();
        expect(await target()).toBe(t.url + project);
      }
      const plain = await visit(f.leadSid, 320, map, false);
      expect(await plain.locator('.path-back').getAttribute('href')).toBe(project);
      await inspect(plain, 'plain-map');
      await plain.locator('.path-back').click();
      await plain.waitForURL(t.url + project);
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  }, 65000);

  it.runIf(manifest)('shows contextual help without navigating, submitting or losing form input in ' + engine, async () => {
    const { browser, visit, inspect, errors } = await workBrowser(engine);
    try {
      const unassigned = await readyWork();
      const detail = await visit(unassigned.leadSid, 1080, unassigned.path + '#start-here');
      const about = info(detail, 'Agent context');
      expect(await about.isVisible()).toBe(true);
      expect(await tooltip(detail).count()).toBe(0);
      expect(await detail.locator('#start-here').innerText()).not.toContain('Opening this page');
      await inspect(detail, 'details');
      await about.hover();
      await visibleTip(detail, 'does not count as an agent read');
      await inspect(detail, 'context');
      await tooltip(detail).hover();
      await detail.mouse.move(0, 0);
      await tooltip(detail).waitFor({ state: 'hidden' });
      // macOS WebKit uses Option+Tab to include controls with default system keyboard settings.
      const tabKey = engine === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
      await detail.locator('.wk-views a[href="#details"]').focus();
      await detail.keyboard.press(tabKey);
      expect(await detail.locator(':focus').getAttribute('aria-label')).toBe('About Agent context');
      await visibleTip(detail, 'reflect your access');
      await detail.keyboard.press('Escape');
      await tooltip(detail).waitFor({ state: 'hidden' });
      await detail.keyboard.press(tabKey);
      await visibleTip(detail, 'An assignment goes to one agent');
      await detail.keyboard.press(tabKey);
      await tooltip(detail).waitFor({ state: 'hidden' });
      await detail.locator('#start-here a[href="#assign-card"]').click();
      await info(detail, 'Assign agent').hover();
      await visibleTip(detail, 'custom brief');
      await detail.keyboard.press('Escape');
      await tooltip(detail).waitFor({ state: 'hidden' });
      expect(await detail.locator('#assign-agent').isVisible()).toBe(true);
      await detail.locator('[data-wk-back]').click();
      expect(await detail.locator('.wk-pop-heading .section-info').count()).toBe(0);
      await choice(detail, 'Assign agent').click();
      await info(detail, 'Assign agent').click();
      await visibleTip(detail, 'custom brief');
      await detail.locator('[data-wk-close]').click();
      await tooltip(detail).waitFor({ state: 'hidden' });
      const touch = await visit(unassigned.leadSid, 320, unassigned.path + '#details', true, true);
      await info(touch, 'Agent context').tap();
      await visibleTip(touch, 'reflect your access');
      await inspect(touch, 'mobile-context');
      await info(touch, 'Agent context').tap();
      await tooltip(touch).waitFor({ state: 'hidden' });
      await info(touch, 'Project notes').tap();
      await visibleTip(touch, 'list_project_notes');
      await touch.locator('#start-here .card-title').tap();
      await tooltip(touch).waitFor({ state: 'hidden' });
      await inspect(touch, 'mobile-details');
      const plain = await visit(unassigned.leadSid, 390, unassigned.path, false);
      await info(plain, 'Agent context').click();
      await visibleTip(plain, 'reflect your access');
      await plain.keyboard.press('Escape');
      await tooltip(plain).waitFor({ state: 'hidden' });

      // Help must neither toggle a disclosure nor send a form.
      const project = unassigned.base.slice(0, -'/work/'.length);
      const policy = await visit(unassigned.leadSid, 390, project + '/governance', true, true);
      const fold = policy.locator('#policy-receipts');
      expect(await fold.evaluate((el: HTMLDetailsElement) => el.open)).toBe(false);
      await info(policy, 'Policy receipts').tap();
      await visibleTip(policy, 'policy hash');
      expect(await fold.evaluate((el: HTMLDetailsElement) => el.open)).toBe(false);
      await fold.locator('.card-title').tap();
      expect(await fold.evaluate((el: HTMLDetailsElement) => el.open)).toBe(true);
      await inspect(policy, 'policy');
      const draft = await visit(unassigned.leadSid, 390, unassigned.base + 'new', true, true);
      const title = draft.locator('input[name="title"]').first();
      await title.fill('Unsent draft');
      await info(draft, 'Acceptance criteria').tap();
      await visibleTip(draft, 'Each criterion');
      expect(await title.inputValue()).toBe('Unsent draft');
      expect(await draft.locator('form :invalid').count()).toBeGreaterThan(0);
      await draft.keyboard.press('Escape');
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  }, 60_000);

  it.runIf(manifest)('opens one work action at a time on desktop and mobile in ' + engine, async () => {
    const f = await delivery();
    const { browser, visit, inspect, errors } = await workBrowser(engine);
    try {
      const owner = await visit(f.leadSid, 1280, f.path);
      await inspect(owner, 'overview');
      expect(await owner.locator('[data-work-view]:visible').count()).toBe(1);
      expect(await owner.locator('#work-detail form:visible').count()).toBe(0);
      await owner.locator('#wk-trigger').click();
      await inspect(owner, 'actions');
      expect(await owner.locator('.wk-choices button:disabled').innerText()).toContain('Accept delivery');
      await choice(owner, 'Request changes').click();
      await inspect(owner, 'changes');
      expect(await owner.locator('#decision input[name=decision]:checked').inputValue()).toBe('request_changes');
      expect(await owner.locator('label[for=decision-reason] .fmark').innerText()).toMatch(/required/i);
      await owner.locator('#decision-reason').fill('Please repeat the pilot.');
      await owner.locator('[data-wk-back]').click();
      await choice(owner, 'Assign agent').click();
      await inspect(owner, 'assign');
      expect(await owner.locator('#assign-agent').inputValue()).toBe('');
      expect(await owner.locator('#assign button[type=submit]').isDisabled()).toBe(true);
      await owner.locator('#assign-agent').selectOption({ index: 1 });
      expect(await owner.locator('#assign button[type=submit]').isEnabled()).toBe(true);
      await owner.keyboard.press('Escape');
      await owner.locator('#wk-trigger').click();
      await choice(owner, 'Request changes').click();
      expect(await owner.locator('#decision-reason').inputValue()).toBe('Please repeat the pilot.');
      await owner.locator('#decision button[type=submit]').click();
      await owner.locator('[data-dlg-ok]:visible').waitFor();
      await owner.keyboard.press('Escape');
      await owner.locator('[data-wk-close]').click();
      await owner.locator('#overview a[href="#criteria-and-readiness"]').click();
      expect(await owner.locator('#criterion-check-4').isVisible()).toBe(true);
      expect((await owner.locator('#wk-trigger').boundingBox()).y >= 0).toBe(true);
      await owner.goBack();
      await owner.locator('#overview:visible').waitFor();
      const mobile = await visit(f.leadSid, 390, f.path + '#assign-card');
      await inspect(mobile, 'mobile-assign');
      expect(await mobile.locator('#assign-agent').isVisible()).toBe(true);
      await mobile.locator('[data-wk-close]').click();
      await inspect(mobile, 'mobile-overview');
      await mobile.locator('#wk-trigger').click();
      await inspect(mobile, 'mobile-menu');
      await choice(mobile, 'Link a record').click();
      await choice(mobile, 'Link GitHub issue').click();
      await inspect(mobile, 'mobile-issue');
      await mobile.locator('[data-wk-back]').click();
      await choice(mobile, 'Add dependency').click();
      await mobile.locator('#add-dependency-on').fill('WORK-999');
      await mobile.locator('#add-dependency button[type=submit]').click();
      await mobile.locator('.wk-panel .wk-pop-note:visible').waitFor();
      expect(await mobile.locator('#add-dependency-on').inputValue()).toBe('WORK-999');
      await inspect(mobile, 'mobile-refusal');
      const member = await visit(f.memberSid, 662, f.path);
      await inspect(member, 'member');
      await member.locator('#wk-trigger').click();
      expect(await choice(member, 'Request changes').count()).toBe(0);
      const plain = await visit(f.leadSid, 390, f.path, false);
      expect(await plain.locator('#assign-agent').isVisible()).toBe(true);
      expect(await plain.locator('form#decision').isVisible()).toBe(true);
      // Walk the rendered menu, including submenus. Compare every reachable
      // POST form with the original server forms, including inline commands.
      const expected = await plain.locator('#work-detail form').evaluateAll((forms: HTMLFormElement[]) =>
        forms.map(f => f.id || f.action).sort());
      const reached = await owner.evaluate(() => {
        const forms = new Set<HTMLFormElement>();
        const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();
        const walk = () => {
          const options = '.wk-choices button';
          const count = document.querySelectorAll(options).length;
          for (let i = 0; i < count; i++) {
            const button = document.querySelectorAll<HTMLButtonElement>(options)[i]!;
            if (button.disabled) continue;
            button.click();
            if (button.matches('.wk-branch')) walk();
            else {
              const visible = Array.from(document.querySelectorAll<HTMLFormElement>('.wk-panel form'))
                .filter(f => f.getClientRects().length);
              if (visible.length !== 1) throw Error('Unexpected form count for ' + button.textContent);
              const panel = document.querySelector('dialog.wk-pop')!;
              if (panel.scrollWidth > panel.clientWidth + 1) throw Error('Horizontal overflow for ' + button.textContent);
              forms.add(visible[0]!);
            }
            click('[data-wk-back]');
          }
        };
        click('#wk-trigger');
        walk();
        click('[data-wk-close]');
        return Array.from(forms, f => f.id || f.action).sort();
      });
      expect(reached).toEqual(expected);
      await owner.locator('#wk-trigger').click();
      await choice(owner, 'Request changes').click();
      await owner.locator('#decision button[type=submit]').click();
      await owner.locator('[data-dlg-ok]:visible').click();
      await owner.waitForURL('**?ok=changes_requested');
      expect(await owner.locator('#overview').innerText()).toContain('Changes were requested');

      const human = await createWork(t.db, f.human, {
        request_id: randomUUID(), project: f.project.id, acceptor: f.lead.username,
        contract: { title: 'Read the report', goal: 'Check the totals.', artifact_kind: 'document' },
        criteria: [{ text: 'Read the report', evidence_kinds: ['human_check'] }],
      });
      assert.ok(!('error' in human));
      const ready = await updateWork(t.db, f.human, {
        request_id: randomUUID(), work_id: human.work_id, expected_version: human.version, operation: 'transition', payload: { to: 'ready' },
      });
      assert.ok(!('error' in ready));
      const submitted = await submitDelivery(t.db, f.human, {
        request_id: randomUUID(), work_id: human.work_id, expected_version: ready.version, spec_revision: ready.spec_revision,
        artifacts: [{ kind: 'file', name: 'report.pdf', sha256: 'b'.repeat(64) }],
      });
      assert.ok(!('error' in submitted));
      await owner.goto(t.url + f.base + human.key + '#decision');
      await owner.locator('#decision:visible').waitFor();
      await owner.locator('[data-wk-back]').click();
      await choice(owner, 'Accept delivery').click();
      expect(await owner.locator('[data-wk-unmet]').isVisible()).toBe(false);
      await owner.locator('#h0_assertion').selectOption('pass');
      await owner.locator('#h0_note').fill('The totals agree with the shipment manifest.');
      await owner.locator('#decision button[type=submit]').click();
      await owner.locator('[data-dlg-ok]:visible').click();
      await owner.waitForURL('**?ok=accepted');
      await inspect(owner, 'accepted');
      expect(errors).toEqual([]);
    } finally { await browser.close(); }
  }, 60_000);
}
