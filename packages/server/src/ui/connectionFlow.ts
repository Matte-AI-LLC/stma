/** The server renders ordinary links and forms. A fragment chooses one panel
 * without a second route. Deep links, browser Back and refused forms keep their
 * context. Browsers without :has still get the unabridged forms. */
export const connectionCss = /* css */ `
.cx-flow,.cx-stack,.cx-panel { display:flex; flex-direction:column; gap:16px; min-width:0; overflow-wrap:anywhere; }
.cx-panel { scroll-margin-top:85px; }
.cx-panel > a { align-self:flex-start; }
.cx-panel > details { min-width:0; }
.cx-panel > * { min-width:0; }
.cx-panel > header h2 { font-size:19px; margin:0 0 4px; }
.cx-panel .btn { max-width:100%; white-space:normal; height:auto; min-height:34px; text-align:center; }
.cx-panel .row { flex-wrap:wrap; }
.cx-panel .card-note { margin:4px 0 0; }
.cx-options { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,230px),1fr)); gap:12px; }
.cx-options > * { display:flex; flex-direction:column; align-items:start; border:1px solid var(--line-frame); padding:18px; gap:6px; border-radius:12px; background:var(--card,#fff); }
.cx-options > :is(a,div):hover,.cx-options > div:focus-within { text-decoration:none; border-color:var(--green); background:var(--green-bg); }
.cx-options a,.cx-options b { color:var(--ink); font-weight:600; font-size:15px; }
.cx-options small { color:var(--txt-2); font-size:13px; line-height:1.55; }
.cx-options > div { position:relative; }
.cx-options > div > a::after { content:""; position:absolute; inset:0; }
.cx-options > div > a:focus-visible::after { outline:2px solid var(--green); border-radius:12px; }
.cx-panel [data-check-expires]:disabled { opacity:.7; cursor:default; }
.cx-panel .cx-note { background:var(--green-bg); color:var(--green-ink); padding:12px 16px; border-radius:9px; font-size:13px; line-height:1.55; margin:0; }
@supports selector(:has(:target)) {
  .cx-flow > .cx-panel { display:none; }
  .cx-flow > .cx-panel:is(:target,:has(:target)),
  .cx-flow:not(:has(.cx-panel:target,.cx-panel :target)) > .cx-panel[data-initial] { display:flex; }
}
`;

export const connectionJs = `
  var connectionPage = document.querySelector('.cx-flow');
  if (connectionPage) {
    var showConnectionSection = function () {
      var section = document.getElementById(window.location.hash.slice(1));
      if (!section || !connectionPage.contains(section)) return;
      if (section.tagName === 'DETAILS') section.open = true;
      if (section.matches('.cx-panel,details,.conn-head')) {
        section.setAttribute('tabindex','-1');
        section.focus({ preventScroll: true });
      }
    };
    window.addEventListener('hashchange', showConnectionSection);
    showConnectionSection();
    connectionPage.addEventListener('click', function (event) {
      var refresh = event.target.closest('[data-check-refresh]');
      if (refresh && refresh.pathname === window.location.pathname && !window.location.search) {
        event.preventDefault();
        history.replaceState(null, '', refresh.href);
        window.location.reload();
      }
      var copy = event.target.closest('[data-check-expires]');
      if (copy && Date.now() >= Number(copy.dataset.checkExpires)) {
        event.preventDefault();
        event.stopPropagation();
        copy.disabled = true;
        copy.removeAttribute('data-copy');
        copy.textContent = copy.closest('#verify') ? 'Expired. Refresh for a new prompt.' : 'Expired. Start over.';
      }
    });
  }
`;
