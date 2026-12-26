/**
 * Enhance the existing server-authorized forms, never a client-side permission
 * table. Keep each node (including request id, evidence snapshot, validation,
 * listeners and unsent text) exactly once. Without dialog support the links
 * and the original forms remain ordinary parts of the document.
 */
export const workDetailJs = String.raw`
(function () {
  const root = document.getElementById('work-detail');
  if (!root) return;
  const dialog = root.querySelector('.wk-pop');
  const fallback = document.getElementById('wk-trigger');
  if (!dialog || !dialog.showModal || !fallback) return;

  const title = dialog.querySelector('h2');
  const back = dialog.querySelector('[data-wk-back]');
  const choices = dialog.querySelector('.wk-choices');
  const panel = dialog.querySelector('.wk-panel');
  const blocks = Array.from(root.querySelectorAll('[data-work-action]'));
  const views = Array.from(root.querySelectorAll('[data-work-view]'));
  const tabs = root.querySelectorAll('.wk-views a');
  const groups = new Map();
  const actionHelp = new Map();
  const previews = new Map();
  const entries = [];
  const refused = document.getElementById(root.dataset.refusedForm || '');
  const refusal = refused && refused.matches('form') && root.contains(refused) && refused.closest('[data-work-action]');
  const error = root.querySelector('[data-wk-refusal]');
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = fallback.className;
  trigger.id = fallback.id;
  trigger.textContent = 'Actions';
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-controls', dialog.id);
  trigger.setAttribute('aria-expanded', 'false');

  // Keep unexpected new forms at their original location, never hide them
  // behind an enhancement that does not know how to reach them.
  if (Array.from(root.querySelectorAll('form')).some(f => !f.closest('[data-work-action]'))) return;
  for (const block of blocks) {
    const group = block.dataset.workGroup;
    const label = block.dataset.workAction;
    // A command's card heading is replaced by the dialog heading. Move
    // its own help with it, keeping the native target and description unique.
    const help = block.querySelector(':scope > .card-head .section-info');
    if (help) actionHelp.set(block, help);
    const preview = block.parentElement.querySelector(':scope > [data-wk-preview]');
    if (preview) previews.set(block, preview);
    if (block.id === 'review-routing') {
      const status = document.createElement('p');
      status.className = 'card-pad small';
      status.textContent = block.querySelector('summary').textContent;
      block.before(status);
    }
    if (block.id === 'decision-card') {
      entries.push({ label: 'Request changes', block, decision: 'request_changes' });
      entries.push({ label: 'Accept delivery', block, decision: 'accept', locked: block.dataset.acceptLocked });
    } else if (block.id === 'assign-card') {
      entries.unshift({ label, block });
    } else if (group) {
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push({ label, block, group });
    } else {
      entries.push({ label, block });
    }
    if (block.tagName === 'DETAILS') block.open = true;
    block.hidden = true;
    panel.appendChild(block);
  }
  for (const name of ['Resolve blocker', 'Edit work', 'Link a record', 'Independent review', 'Provider comments', 'Change status']) {
    if (groups.has(name)) entries.push({ label: name, group: name });
  }
  for (const name of groups.keys()) {
    if (!entries.some(item => item.group === name)) entries.push({ label: name, group: name });
  }

  const agent = panel.querySelector('#assign-agent');
  if (agent) {
    const update = () => { agent.form.querySelector('[type=submit]').disabled = !agent.value; };
    agent.addEventListener('change', update);
    update();
  }
  fallback.replaceWith(trigger);
  trigger.hidden = !entries.length;
  root.classList.add('wk-enhanced');

  function showView(name) {
    for (const view of views) view.hidden = view.dataset.workView !== name;
    for (const tab of tabs) {
      if (tab.hash === '#' + name) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
  }

  let activeGroup = '';
  function display(heading, block, group) {
    activeGroup = group;
    title.textContent = heading;
    title.parentElement.querySelector('.section-info')?.remove();
    if (actionHelp.has(block)) title.after(actionHelp.get(block));
    back.hidden = !block && !group;
    for (const part of blocks) part.hidden = part !== block;
    choices.hidden = !!block;
    panel.hidden = !block;
    dialog.classList.toggle('wk-choosing', !block);
    dialog.classList.toggle('wk-wide', !!block && !!block.querySelector('#edit-contract, #decision, #link'));
    const box = trigger.getBoundingClientRect();
    dialog.style.setProperty('--wk-top', Math.max(8, Math.min(box.bottom + 6, innerHeight / 3)) + 'px');
    if (!dialog.open) openModal(dialog);
    trigger.setAttribute('aria-expanded', 'true');
    dialog.scrollTop = 0;
    const focus = block
      ? block.querySelector('select, input:not([type=hidden]):not([type=radio]), textarea') || block.querySelector('a[href], button')
      : choices.querySelector('button:not(:disabled)');
    (focus || back).focus({ preventScroll: true });
  }

  function choose(group) {
    const items = group ? groups.get(group) : entries;
    choices.replaceChildren();
    for (const item of items) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = item.label;
      if (item.locked) {
        button.disabled = true;
        const why = document.createElement('span');
        why.textContent = item.locked;
        button.appendChild(why);
      } else if (!item.block) {
        button.className = 'wk-branch';
      }
      button.addEventListener('click', () => item.block ? select(item.block, item.decision) : choose(item.group));
      choices.appendChild(button);
    }
    display(group || 'Actions', null, group);
  }

  function decisionFields(form, decision) {
    const unmet = form.querySelector('[data-wk-unmet]');
    unmet.hidden = unmet.disabled = decision === 'accept';
    const reason = form.elements.reason;
    const override = reason.hasAttribute('data-override');
    reason.required = override || decision === 'request_changes';
    const mark = form.querySelector('label[for=decision-reason] .fmark');
    mark.textContent = reason.required ? 'required' : 'optional';
    mark.className = 'fmark ' + (reason.required ? 'fmark-req' : 'fmark-opt');
    if (!override) form.querySelector('#decision-reason-help').textContent =
      decision === 'request_changes' ? 'Tell the agent what needs to change.' :
      decision === 'accept' ? 'Add a note to the acceptance record.' : 'Required when requesting changes.';
    form.querySelector('[type=submit]').textContent = decision === 'request_changes' ? 'Request changes' :
      decision === 'accept' ? 'Accept delivery' : 'Record decision';
  }
  const decisionForm = panel.querySelector('#decision');
  if (decisionForm) decisionForm.addEventListener('change', e => {
    if (e.target.name === 'decision') decisionFields(decisionForm, e.target.value);
  });

  function select(block, decision) {
    if (block.id === 'decision-card') {
      const form = block.querySelector('form');
      if (decision) {
        const option = form.querySelector('input[name=decision][value="' + decision + '"]');
        if (!option) return;
        option.checked = true;
      }
      form.querySelector('[data-wk-decision]').hidden = !!decision;
      decisionFields(form, form.querySelector('input[name=decision]:checked')?.value);
    }
    panel.querySelectorAll('.wk-pop-note, .wk-post-copy').forEach(p => p.remove());
    if (previews.has(block)) {
      const copy = document.createElement('pre');
      copy.className = 'wk-post-copy';
      copy.textContent = previews.get(block).textContent;
      panel.prepend(copy);
    }
    const message = error && error.querySelector('.tag + span');
    const notes = [block === refusal && message && message.textContent, block.dataset.workContext];
    for (const text of notes) {
      if (!text) continue;
      const p = document.createElement('p');
      p.className = 'wk-pop-note';
      p.textContent = text;
      panel.prepend(p);
    }
    const label = decision ? (decision === 'accept' ? 'Accept delivery' : 'Request changes') : block.dataset.workAction;
    display(label, block, block.dataset.workGroup || '');
  }

  trigger.addEventListener('click', () => choose(''));
  choices.addEventListener('keydown', e => {
    const options = Array.from(choices.querySelectorAll('button:enabled'));
    const index = options.indexOf(e.target);
    if (index < 0) return;
    const positions = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: options.length - 1 };
    if (!Object.hasOwn(positions, e.key)) return;
    e.preventDefault();
    options[(positions[e.key] + options.length) % options.length].focus();
  });
  back.addEventListener('click', () => choose(panel.hidden ? '' : activeGroup));
  dialog.querySelector('[data-wk-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', e => {
    if (e.target !== dialog) return;
    const b = dialog.getBoundingClientRect();
    if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) dialog.close();
  });
  dialog.addEventListener('close', () => {
    trigger.setAttribute('aria-expanded', 'false');
    trigger.focus({ preventScroll: true });
  });

  // Links from the queue, a criterion, Agent context, a redirect or a bookmark
  // still address their original element, even when it now lives in a dialog.
  function reveal(target) {
    if (!target || !root.contains(target)) return false;
    const block = target.closest('[data-work-action]');
    if (block) {
      select(block);
      for (let el = target.parentElement; el && el !== dialog; el = el.parentElement) {
        if (el.tagName === 'DETAILS') el.open = true;
      }
      return true;
    }
    if (target.id === 'edit-card' && groups.has('Edit work')) { choose('Edit work'); return true; }
    if (target.id === 'work-actions' && entries.length) { choose(''); return true; }
    const view = target.closest('[data-work-view]');
    if (!view) return false;
    if (dialog.open) dialog.close();
    showView(view.dataset.workView);
    for (let el = target; el && el !== view; el = el.parentElement) {
      if (el.tagName === 'DETAILS') el.open = true;
    }
    if (target !== view) target.scrollIntoView({ block: 'start' });
    return true;
  }
  function navigate() {
    const target = document.getElementById(location.hash.slice(1));
    if (!reveal(target)) {
      if (dialog.open) dialog.close();
      showView('overview');
    }
  }
  root.addEventListener('click', e => {
    const link = e.target.closest('a[href^="#"]');
    if (!link || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const target = document.getElementById(link.hash.slice(1));
    if (!target || !root.contains(target)) return;
    // Keep modal actions out of history. A view change, in contrast, is a
    // useful Back destination and never needs to reload the versioned forms.
    if (target.closest('[data-work-action]') || target.id === 'edit-card') {
      if (reveal(target)) e.preventDefault();
    } else if (target.closest('[data-work-view]')) {
      e.preventDefault();
      if (location.hash !== link.hash) history.pushState(history.state, '', link.hash);
      reveal(target);
      if (!link.closest('.wk-views') && target.matches('[data-work-view]')) root.scrollIntoView();
    }
  });
  window.addEventListener('hashchange', navigate);
  showView('overview');
  if (refusal) select(refusal);
  else if (location.hash) navigate();
})();
`;
