import { type accountLabelHistory, type AccountLabel, labelNames } from '../lib/accountTestLabels';

export const AccountClassification = ({ id, isolated, history, params }: {
  id: string;
  isolated: boolean;
  history: Awaited<ReturnType<typeof accountLabelHistory>>;
  params: string;
}) => {
  const current = history[0]?.category ?? 'none';
  return <section class="card card-pad account-label" id="classification">
    <div>
      <div class="card-title">Test classification{' '}
        <span class={`pill ${isolated || current !== 'none' ? 'pill-open' : 'pill-member'}`}>
          {isolated ? 'Isolated test' : labelNames[current]}
        </span>
      </div>
      <div class="card-note">{isolated
        ? 'Always counted as a test. Manage its isolated workspace and temporary access separately.'
        : 'Use for internal accounts. A label excludes the account from activation and makes its activity filterable. Sign-in, roles, billing and quotas stay the same.'}</div>
    </div>
    {!isolated ? <form class="inline m0" method="post" action={`/admin/users/${id}/test-label${params}`}>
      <input type="hidden" name="revision" value={history[0]?.id ?? 'new'} />
      <select class="in" name="category" aria-label="Test label">
        {(['none', 'qa', 'demo', 'automation'] as AccountLabel[]).map((key) =>
          <option value={key} selected={key === current}>{key === 'none' && current !== 'none' ? 'Remove label' : labelNames[key]}</option>)}
      </select>
      <button type="submit" class="btn">Save label</button>
    </form> : null}
    {history.length ? <details class="small">
      <summary>Label history · latest {history.length}</summary>
      <ol>{history.map(({ category, at, operator }) => <li>
        <time datetime={at.toISOString()}>{at.toISOString().slice(0, 19).replace('T', ' ')} UTC</time>
        {' · '}{operator ?? 'Deleted operator'} · {category === 'none' ? 'Removed label' : labelNames[category]}
      </li>)}</ol>
    </details> : null}
  </section>;
};
