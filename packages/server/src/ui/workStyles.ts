/** Work board and the review sequence share the existing console palette. */
export const workCss = /* css */ `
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
