/**
 * A criterion's result, in the words and pill colours every Work card uses.
 * One table, read by the Work pages and the harness cards, so a result cannot
 * read "Passes" in one card and something else in the card beside it.
 */
export const RESULT_PILL: Record<string, string> = {
  pass: 'pill-active',
  fail: 'pill-danger',
  unknown: 'pill-muted',
  stale: 'pill-warn',
  inconclusive: 'pill-warn',
};

export const RESULT_LABEL: Record<string, string> = {
  pass: 'Passes',
  fail: 'Fails',
  unknown: 'Unknown',
  stale: 'Stale',
  inconclusive: 'Inconclusive',
};
