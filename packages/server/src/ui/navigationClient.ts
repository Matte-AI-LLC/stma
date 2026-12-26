/**
 * The server supplies all destinations. A one-use, same-tab hint preserves the
 * view someone actually left, including a Work tab or a filtered agent map.
 * Never use an arbitrary referrer, stored URL or query parameter as the link.
 */
export const navigationJs = String.raw`
(function () {
  const back = document.querySelector('.path-back');
  if (!back) return;
  const slot = 'stma.next-view';
  const origin = location.origin;
  const local = value => {
    if (!value || typeof value !== 'string') return null;
    const url = new URL(value, origin);
    if (url.origin !== origin || url.username || url.password ||
        !/^\/(?:app|admin)(?:\/|$)/.test(url.pathname)) return null;
    return url;
  };
  // No form values, message text, free-text searches, notices or action fragments.
  const view = url => {
    const params = new URLSearchParams();
    for (const key of ['team','project','tab','page','cursor','archived','only','run','scope','view','status','window','tests','country','sort','direction']) {
      const value = url.searchParams.get(key);
      if (value && value.length <= 512 && /^[\w.:~-]+$/.test(value)) params.set(key, value);
    }
    const hash = /^#(overview|evidence|activity|details|assigned-work|security|invites|projects)$/.test(url.hash) ? url.hash : '';
    return url.pathname + (params.size ? '?' + params : '') + hash;
  };
  const samePage = (a, b) => a && b && a.pathname === b.pathname &&
    ['team','project'].every(k => a.searchParams.get(k) === b.searchParams.get(k));
  const here = local(location.href);
  if (!here) return;
  const path = back.closest('.page-path');
  const parents = [
    back, ...(path?.querySelectorAll('.crumb a') || []),
    ...document.querySelectorAll('a[data-back-source]'), ...document.querySelectorAll('a.rail-link'),
  ];
  const source = previous => {
    if (!previous) return;
    const anchor = parents.find(a => samePage(previous, local(a.href)));
    if (anchor) {
      const label = anchor.dataset.backSource ||
        (anchor.matches('.rail-link') ? anchor.firstChild.textContent : anchor.textContent).trim();
      const board = previous.pathname.endsWith('/work') && previous.searchParams.get('tab') === 'board';
      return { link: local(anchor.href), label: board ? 'Board' : label, anchor };
    }
    // A workspace queue links to item pages inside each of its projects.
    const workspace = here.pathname.match(/^(\/app\/teams\/[^/]+)\/projects\//)?.[1];
    if (workspace && previous.pathname === workspace + '/work' &&
        parents.some(a => local(a.href)?.pathname === workspace)) {
      return { link: local(workspace + '/work'), label: 'Work queue' };
    }
    // Project notes can also be opened from an item's Details tab. Rebuild
    // that link only for a Work key under this page's own project.
    const item = previous.pathname.match(/^(\/app\/teams\/[^/]+\/projects\/[^/]+)\/work\/(WORK-[1-9]\d{0,9})$/);
    if (item && parents.some(a => local(a.href)?.pathname === item[1])) {
      return { link: local(item[1] + '/work/' + item[2]), label: item[2] };
    }
  };
  const chain = value => Array.isArray(value) ? value.slice(0, 8).filter(s => typeof s === 'string') : [];
  let trail = [];
  try {
    const raw = sessionStorage.getItem(slot);
    sessionStorage.removeItem(slot);
    const move = raw && JSON.parse(raw);
    const ref = local(document.referrer);
    if (move && move.until >= Date.now() && move.to === view(here) && ref &&
        samePage(ref, local(move.from))) {
      trail = chain(move.trail);
    } else {
      trail = chain(history.state?.stmaTrail);
    }
    const previous = local(trail[0]);
    const match = source(previous);
    if (match && !samePage(previous, here)) {
      const { link, label, anchor } = match;
      // The server's own scope, path and fixed parameters always win.
      const saved = new URL(view(previous), origin);
      saved.searchParams.forEach((v, k) => { if (!link.searchParams.has(k)) link.searchParams.set(k, v); });
      if (!link.hash) link.hash = saved.hash;
      back.href = link.href;
      back.title = 'Back to ' + label;
      back.setAttribute('aria-label', back.title);
      back.querySelector('span').textContent = label;
      if (anchor !== back) path?.classList.add('path-via');
      if (anchor?.matches('.headacts [data-back-source]')) anchor.hidden = true;
    } else {
      trail = [];
    }
    if (trail.length || history.state?.stmaTrail) history.replaceState({ ...history.state, stmaTrail: trail }, '');
  } catch (_) { trail = []; }
  // A tab/filter change stays on the same page. Returning to an ancestor
  // consumes it, so Map → People → Map cannot turn into a two-page loop.
  document.addEventListener('click', e => {
    const a = e.target.closest?.('a[href]');
    if (!a || e.defaultPrevented || e.button || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey ||
        a.target || a.hasAttribute('download')) return;
    try {
      const to = local(a.href), from = local(location.href);
      if (!to || !from || (to.pathname === from.pathname && to.search === from.search)) return;
      const found = trail.findIndex(s => samePage(to, local(s)));
      const next = samePage(from, to) ? trail : found >= 0 ? trail.slice(found + 1)
        : a === back || path?.querySelector('.crumb')?.contains(a) ? [] : [view(from), ...trail].slice(0, 8);
      sessionStorage.setItem(slot, JSON.stringify({ to: view(to), from: view(from), trail: next, until: Date.now() + 30000 }));
    } catch (_) { /* The server-rendered parent always works. */ }
  });
})();
`;
