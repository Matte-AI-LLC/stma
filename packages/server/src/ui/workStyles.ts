/** Work board and the review sequence share the existing console palette. */
export const workCss = /* css */ `
/* Item detail uses the normal console rail. Only the selected reading and
   the selected command are visible after progressive enhancement. */
.pagehead.wk-detail-head { position:sticky; top:0; z-index:4; align-items:center; flex-wrap:nowrap; gap:12px; border:0; padding:12px 20px; }
.wk-item-title { background:#fff; margin:0; padding:2px 20px 0; font:600 clamp(20px,2.2vw,26px)/1.24 var(--sans); letter-spacing:-.035em; overflow-wrap:anywhere; text-wrap:pretty; }
.wk-brief-heading { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px 16px; }
.wk-detail-trail { display:flex; align-items:center; gap:10px; min-width:0; flex-wrap:wrap; }
.wk-detail-head .page-path { margin:0; }
.wk-detail-trail .crumb { margin:0; font-size:12px; line-height:1.5; overflow-wrap:anywhere; }
.wk-detail-trail .crumb a { display:inline-block; max-width:min(180px,18vw); overflow:hidden; white-space:nowrap; text-overflow:ellipsis; vertical-align:bottom; }
.wk-detail-trail .pill { text-transform:none; letter-spacing:0; font-size:12px; border-radius:6px; }
.wk-trigger::after,.wk-branch::after { content:""; width:6px; height:6px; border:solid currentColor; border-width:0 1.5px 1.5px 0; transform:rotate(45deg); margin:-3px 2px 0 5px; flex:none; }
.wk-trigger[aria-expanded=true]::after { transform:rotate(225deg); margin-top:3px; }
.wk-detail [hidden],.wk-detail-head [hidden],.wk-pop:not([open]) { display:none !important; }
.wk-detail { container:work-detail / inline-size; overflow-wrap:anywhere; }
.wk-views { display:flex; flex-wrap:wrap; gap:clamp(12px,3cqi,30px); border-bottom:1px solid var(--line); }
.wk-views a { display:inline-flex; align-items:center; gap:6px; padding:5px 0 12px; font:500 14px/1.3 var(--sans); color:var(--txt-2); }
.wk-views a:hover,.wk-views [aria-current] { text-decoration:none; color:var(--ink); }
.wk-views [aria-current] { box-shadow:0 2px 0 var(--green-strong); font-weight:600; }
.wk-views a span { background:var(--blue-bg); color:var(--txt-2); border-radius:5px; padding:2px 5px; font:500 11px/1.2 var(--sans); }
.wk-overview { display:grid; grid-template-columns:minmax(0,1fr) minmax(210px,29%); align-items:start; gap:clamp(18px,3cqi,36px); padding:9px 0; }
.wk-overview h2,.wk-pop-heading h2 { margin:0; font:600 16px/1.35 var(--sans); letter-spacing:-.02em; }
.wk-brief { display:grid; gap:17px; min-width:0; font-size:13px; }
.wk-brief p { margin:0; color:var(--ink-2); font:400 14px/1.55 var(--sans); max-width:84ch; }
.wk-brief a,.wk-properties a { color:var(--green-strong); font-weight:500; }
.wk-summary-checks { display:grid; gap:9px; }
.wk-summary-checks span b { color:var(--green-ink); font-weight:600; }
.wk-meter { display:flex; gap:clamp(1px,.4cqi,5px); height:5px; }
.wk-meter span { flex:1; background:var(--ctl-border); border-radius:4px; }
.wk-meter [data-result=pass] { background:var(--green); }
.wk-meter [data-result=fail] { background:var(--red); }
.wk-meter [data-result=stale],.wk-meter [data-result=inconclusive] { background:#ce8828; }
.wk-hint { padding:15px 16px; background:var(--blue-bg); border-radius:9px; display:grid; gap:7px; }
.wk-hint.wk-attention { background:var(--amber-bg); }
.wk-attention > b { color:var(--amber-ink); }
.wk-attention > b::before { content:"!"; text-align:center; display:inline-block; width:15px; margin-right:7px; border:1.5px solid; border-radius:50%; font:600 11px/15px var(--sans); }
.wk-summary-links { margin-top:2px; }
.wk-properties { border-left:1px solid var(--line); padding-left:clamp(18px,3cqi,36px); }
.wk-properties h2 { font-size:14px; }
.wk-properties dl { display:grid; grid-template-columns:auto minmax(0,1fr); gap:14px 20px; margin:19px 0 0; font-size:13px; }
.wk-properties dt { color:var(--txt-2); }
.wk-properties dd { margin:0; font-weight:500; }
.wk-detail,.wk-detail [id] { scroll-margin-top:90px; }
.wk-detail [data-work-view],.wk-detail #start-here { scroll-margin-top:136px; }
.wk-enhanced #activity { order:1; }
.wk-enhanced [data-work-view=activity]:not(#activity) { order:2; }
.wk-pop { position:fixed; margin:0; inset:var(--wk-top,80px) 20px auto auto; width:min(408px,calc(100% - 40px)); max-width:none; max-height:calc(100dvh - var(--wk-top,80px) - 16px); padding:0; color:var(--ink); border:1px solid var(--ctl-border); border-radius:12px; box-shadow:0 12px 40px #11182026,0 2px 8px #11182010; overflow:auto; overscroll-behavior:contain; font:400 14px/1.45 var(--sans); }
.wk-pop::backdrop { background:rgba(20,23,26,.06); }
.wk-pop.wk-choosing { width:min(304px,calc(100% - 40px)); }
.wk-pop.wk-wide { margin:auto; inset:0; width:min(740px,calc(100% - 40px)); max-height:calc(100dvh - 40px); }
.wk-wide::backdrop { background:rgba(20,23,26,.32); }
.wk-pop-heading { position:sticky; top:0; display:flex; align-items:center; gap:7px; padding:10px 12px; border-bottom:1px solid var(--line); background:#fff; z-index:1; }
.wk-pop-heading > .info-heading { flex:1; padding-left:4px; }
.wk-pop-heading h2 { font-size:15px; }
.wk-pop-heading > button,.wk-choices button { margin:0; background:none; border:0; color:var(--ink); cursor:pointer; border-radius:7px; }
.wk-pop-heading > button { display:grid; place-content:center; width:30px; height:30px; font:400 20px/1 var(--sans); }
.wk-choices { display:grid; gap:2px; padding:7px; }
.wk-choices button { display:flex; align-items:center; justify-content:space-between; gap:10px; width:100%; text-align:left; padding:11px 12px; font:500 14px/1.35 var(--sans); overflow-wrap:anywhere; }
.wk-choices button:hover:not(:disabled),.wk-pop-heading > button:hover { background:#f4f5f4; }
.wk-choices button:disabled { color:var(--txt-3); cursor:not-allowed; }
.wk-choices button span { color:var(--amber-ink); font-size:11px; }
.wk-branch::after { transform:rotate(-45deg); margin-top:0; }
.wk-choices :not(.wk-branch) + .wk-branch { border-top:1px solid var(--line); border-radius:0; margin-top:4px; }
.wk-panel { padding:16px; min-width:0; }
.wk-panel > details > summary,.wk-panel > .card .card-title,.wk-panel #decision-card > h3 { display:none; }
.wk-panel > .card,.wk-panel > .card-pad,.wk-panel > .card .card-pad,.wk-panel > .card .card-head { border:none; padding:0; }
.wk-panel > .card > .card-head:has(.info-heading) { display:none; }
.wk-panel .wk-form,.wk-panel form { margin:0; min-width:0; }
.wk-panel #decision,.wk-panel #review-routing form { margin-top:14px; }
.wk-panel .wk-inline-form { align-items:stretch; }
.wk-panel .wk-inline-form .in { max-width:none; }
.wk-panel .field { min-width:0; max-width:100%; }
.wk-panel .flow-form-row { grid-template-columns:repeat(auto-fit,minmax(min(210px,100%),1fr)); }
.wk-panel select { width:100%; text-overflow:ellipsis; overflow:hidden; }
.wk-panel :is(select,textarea,input,.btn) { max-width:100%; min-width:0; }
.wk-panel .btn { min-height:36px; white-space:normal; height:auto; padding-block:8px; text-align:center; }
.wk-panel .btn:disabled { background:var(--line-2); border-color:var(--line); color:var(--txt-2); cursor:not-allowed; }
.wk-panel .wk-brief-option { border-top:0; padding-top:0; color:var(--green-strong); }
.wk-pop-note { padding:10px 12px; margin:0 0 12px; border-radius:6px; background:var(--amber-bg); font-size:13px; }
.wk-panel .wk-post-copy { white-space:pre-wrap; overflow-wrap:anywhere; font-size:12px; }
@container work-detail (max-width:620px) {
  .wk-overview { grid-template-columns:minmax(0,1fr); gap:20px; }
  .wk-properties { border:0; border-top:1px solid var(--line); padding:16px 0 0; }
  .wk-properties dl { grid-template-columns:auto minmax(0,1fr) auto minmax(0,1fr); gap:10px 12px; }
}
@container work-detail (max-width:420px) {
  .wk-properties dl { grid-template-columns:auto minmax(0,1fr); }
  .wk-views { justify-content:space-between; gap:6px; }
  .wk-views a { font-size:12px; min-height:44px; }
  .wk-views a span { display:none; }
  .wk-brief-heading { gap:6px; }
}
@media (max-width:640px) {
  .pagehead.wk-detail-head { padding:10px 14px; gap:6px; }
  .wk-item-title { padding-inline:14px; }
  .wk-detail-head .page-path { flex-wrap:nowrap; }
  .wk-detail-head .path-back { max-width:clamp(108px,30vw,142px); }
  .wk-detail-head .crumb > :not([aria-current]) { display:none; }
  .wk-detail-head .crumb { white-space:nowrap; }
  .wk-detail-trail { gap:5px; }
  .wk-detail-head .wk-trigger { padding-inline:11px; min-height:42px; }
  .wk-pop,.wk-pop.wk-choosing,.wk-pop.wk-wide { width:calc(100% - 20px); inset:10px 10px auto; margin:0; max-height:calc(100dvh - 20px); }
  .wk-pop.wk-choosing { inset:var(--wk-top) 10px auto; max-height:calc(100dvh - var(--wk-top) - 10px); }
  .wk-pop-heading > button,.wk-choices button,.wk-panel .btn { min-height:44px; min-width:44px; }
  .wk-panel :is(.in,select,textarea) { font-size:16px; }
  .wk-panel .wk-crit-row,.wk-panel .flow-form-row { grid-template-columns:minmax(0,1fr); }
}
.wk-board-summary { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; padding:12px 16px; }
.wk-board { display:grid; grid-template-columns:repeat(6,minmax(198px,1fr)); overflow-x:auto; overscroll-behavior-x:contain; border-top:1px solid var(--line); background:#f8f8f6; }
.wk-board:focus-visible { outline:2px solid var(--green); outline-offset:-2px; }
.wk-lane { min-width:0; padding:0 10px 12px; }
.wk-lane + .wk-lane { border-left:1px solid var(--line-frame); }
.wk-lane h2 { display:flex; align-items:center; justify-content:space-between; font-size:12px; margin:14px 4px; }
.wk-lane > p { text-align:center; padding:14px 6px; border:1px dashed var(--ctl-border); border-radius:8px; }
.wk-ticket { display:grid; gap:6px; padding:13px; margin-top:10px; overflow-wrap:anywhere; }
.wk-ticket .wk-board-summary { padding:0; }
.wk-ticket h3 { margin:0 0 3px; font:600 14px/1.35 var(--sans); }
.wk-ticket h3 a { color:var(--ink); }
.wk-ticket h3 a:hover { color:var(--green-strong); }
.wk-ticket .wk-flags { margin:0; }
.wk-ticket .wk-flags:empty { display:none; }
.wk-hold { color:var(--red-ink); }
.wk-proof { border-top:1px solid var(--line-2); margin-top:3px; padding-top:8px; }
.wk-review-path { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,170px),1fr)); gap:10px; margin:0; list-style:none; padding:0; }
.wk-review-path li { padding:10px 12px; background:var(--blue-bg); border-radius:8px; overflow-wrap:anywhere; }
.wk-review-path li[aria-current=step] { background:var(--amber-bg); box-shadow:inset 0 0 0 1px var(--amber-line); }
.wk-review-path li[data-passed] { color:var(--green-ink); background:var(--green-bg); }
.wk-template:has(option:checked[value="ci_review_v1"]) .wk-ci-inputs { display:grid; }
.wk-template:has(.wk-template-choice option:checked:not([value="ci_review_v1"])) .wk-ci-inputs { display:none; }
@media (max-width:640px) {
  .wk-board { grid-template-columns:1fr; }
  .wk-lane + .wk-lane { border-left:none; border-top:1px solid var(--line-frame); }
}
`;
