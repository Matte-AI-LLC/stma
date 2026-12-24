export const adminDirectoryCss = /* css */ `
.admin-tabs { flex-wrap:wrap; row-gap:6px }
.admin-tabs .tab { white-space:nowrap }
.directory-tools { display:flex; align-items:center; flex-wrap:wrap; gap:12px; margin:0 0 14px }
.directory-tools .account-segment { flex:1 1 470px; margin:0 }
.directory-tools .group-total { margin-left:12px }
.test-create { margin:0 }
.directory-filter-toggle { display:none }
.test-create[open] { flex:1 1 100%; padding:16px; background:white; border:1px solid var(--line); border-radius:10px }
.test-create summary { cursor:pointer }
.test-create form { display:flex; gap:14px; flex-wrap:wrap; align-items:end }
.test-create form .field { margin:0; flex:1 1 180px; min-width:0 }
.account-directory { container:accounts / inline-size; min-width:0; color:var(--ink); }
.account-directory .field, .account-directory select.in, .account-directory input.in { min-width:0 !important; width:100%; max-width:none; margin:0 }
.account-directory .field > span { font-size:12px; color:var(--txt-2); font-weight:500 }
.account-segment, .filter-quick, .filter-actions, .directory-regions, .directory-badges {
  display:flex; align-items:center; flex-wrap:wrap; gap:8px;
}
.account-segment { margin:0 0 14px; gap:5px }
.account-segment > a, .filter-quick a, .directory-regions a {
  padding:7px 11px; background:white; border:1px solid var(--line); color:var(--txt-2);
  font:500 13px/1.25 var(--sans); border-radius:7px; white-space:nowrap;
}
.account-segment > a:hover, .filter-quick a:hover, .directory-regions a:hover { background:var(--green-bg); color:var(--green-ink); text-decoration:none }
.account-segment a[aria-current] { background:var(--ink); border-color:var(--ink); color:white }
.group-total { margin-left:auto; font-size:12px; color:var(--txt-2) }
.directory-filters { padding:16px 18px }
.filter-primary, .filter-grid { display:grid; gap:12px; align-items:end; grid-template-columns:minmax(190px,1.75fr) repeat(3,minmax(0,1fr)) auto }
.filter-primary .filter-actions { flex-wrap:nowrap }
.filter-quick { margin:14px 0 10px; gap:6px }
.filter-quick a, .directory-regions a { font-size:12px; border-radius:16px; padding:5px 10px }
.filter-quick a[aria-current], .directory-regions a[aria-current] { background:var(--green-bg); color:var(--green-ink); border-color:var(--green-line) }
.filter-quick select.in { width:auto; height:30px; font-size:13px }
.directory-filters summary, .account-label summary { font:500 13px/1.5 var(--sans); color:var(--green-strong); cursor:pointer }
.filter-grid { grid-template-columns:repeat(auto-fit,minmax(min(165px,100%),1fr)); padding:14px 0 }
.directory-stats { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:14px; padding:21px 0 16px }
.directory-stats > div { padding-left:16px; border-left:1px solid var(--line); font-size:12px; color:var(--txt-2); font-variant-numeric:tabular-nums }
.directory-stats > div:first-child { border:none; padding:0 }
.directory-stats span { display:block; margin-bottom:4px }
.directory-stats strong { color:var(--ink); font-size:24px; letter-spacing:-.04em; font-weight:600 }
.directory-regions { margin:0 0 14px; color:var(--txt-2); font-size:12px }
.directory-regions b { margin-left:4px; color:var(--green-ink); font-variant-numeric:tabular-nums }
.directory-regions a { max-width:100%; white-space:normal; overflow-wrap:anywhere }
.directory-regions details { min-width:0 }
.directory-regions summary { color:var(--green-strong); padding:5px 4px; cursor:pointer; font-weight:500 }
.directory-regions details[open] { flex-basis:100% }
.directory-regions details > div { display:flex; gap:6px; flex-wrap:wrap; max-height:15rem; padding:4px; overflow:auto }
.directory-results { overflow:hidden }
.directory-results table.tbl { table-layout:fixed }
.directory-results .tbl th, .directory-results .tbl td { text-align:left; padding:13px 10px; white-space:normal; overflow-wrap:anywhere }
.directory-results .tbl th:first-child { width:27% }
.directory-results .tbl th:nth-child(2) { width:12% }
.directory-results .tbl th:nth-child(3) { width:21% }
.directory-results .tbl th:last-child { width:98px }
.directory-results .tbl td:first-child, .directory-results .tbl th:first-child { padding-left:16px }
.directory-results .tbl td:last-child, .directory-results .tbl th:last-child { text-align:center }
.directory-results td:last-child a.small { display:block; margin-top:6px }
.directory-results .tbl tbody tr:hover { background:#fbfcfa }
.directory-results .muted, .account-directory>p { color:var(--txt-3) }
.directory-email { color:var(--txt-2); font-size:12px; margin-top:3px }
.directory-badges { margin-top:6px; font-size:11px; color:var(--txt-3); gap:5px }
.directory-memberships { display:grid; gap:5px; font-size:12px }
.account-label { display:flex; align-items:center; flex-wrap:wrap; gap:12px }
.account-label > div { flex:1 1 330px; min-width:0 }
.account-label details { flex-basis:100%; overflow-wrap:anywhere }
.account-label form { flex-wrap:wrap }
@container accounts (max-width:840px) {
  .filter-primary { grid-template-columns:repeat(3,minmax(0,1fr)) }
  .filter-primary > label:first-child { grid-column:span 2 }
  .directory-results table.tbl, .directory-results tbody { display:block }
  .directory-results thead { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%) }
  .directory-results tbody tr { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:14px; padding:16px; border-bottom:1px solid var(--line) }
  .directory-results .tbl tbody tr td { display:block; padding:0; border:none; min-width:0 }
  .directory-results .tbl td:first-child, .directory-results .tbl td:last-child { grid-column:1 / -1 }
  .directory-results .tbl td[data-field]::before { content:attr(data-field); display:block; margin-bottom:3px; color:var(--txt-2); font-size:11px; font-weight:500 }
  .directory-results .tbl tbody tr td:last-child { display:flex; align-items:center; text-align:left; gap:12px }
  .directory-results .tbl td:last-child a.small { margin:0 }
  .directory-stats { gap:8px }
  .directory-stats > div { padding-left:8px }
}
@media (max-width:700px) {
  .directory-head > a, .directory-head .sub { display:none }
}
@container accounts (max-width:600px) {
  .directory-tools { gap:8px }
  .directory-tools .group-total { margin:4px 0 0 }
  .directory-filter-toggle { display:flex; gap:8px; align-items:center; color:var(--green-strong); font-weight:500; cursor:pointer; font-size:14px }
  .directory-filter-toggle input { width:16px; height:16px; accent-color:var(--green-strong) }
  .directory-filters:has(.directory-filter-toggle input:not(:checked)) .filter-primary, .directory-filters:has(.directory-filter-toggle input:not(:checked)) details { display:none }
  .directory-filters:has(.directory-filter-toggle input:not(:checked)) .filter-quick { margin-bottom:0 }
  .directory-filters:has(.directory-filter-toggle input:checked) .filter-primary { margin-top:12px }
  .directory-filters { padding:12px }
  .directory-filters .field > span { font-size:12px }
  .filter-primary, .filter-grid { grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px 8px }
  .filter-grid .field:last-child { grid-column:1 / -1 }
  .group-total { margin:4px 0 0; flex-basis:100% }
  .account-segment > a { padding:7px 9px; font-size:12px }
  .directory-stats { grid-template-columns:repeat(3,minmax(0,1fr)); row-gap:14px }
  .directory-stats > div:nth-child(4) { padding:0; border:none }
  .directory-stats strong { font-size:20px }
  .directory-regions { gap:5px }
  .directory-regions > span { flex-basis:100% }
  .filter-actions { gap:5px }
  .filter-actions .btn { padding-inline:10px }
}
@container accounts (max-width:315px) {
  .filter-primary, .filter-grid { grid-template-columns:minmax(0,1fr) }
  .filter-primary > label:first-child { grid-column:span 1 }
  .filter-actions .btn { flex-grow:1 }
}
`;
