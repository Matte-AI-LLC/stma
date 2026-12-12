import { QUOTA_CRITICAL_PCT, QUOTA_WARNING_PCT } from '@bridge/shared';
import { timeAgo } from '../lib/format';
import { USAGE_SPEND_DAYS, usd, type AgentUsage } from '../domain/usageReadout';

/**
 * What each agent reported about its own allowance and spend (research
 * package S5), for the roster pages. Measured and estimated figures stay in
 * separate words, and the card says what it is not: an invoice.
 */
export const UsageCard = ({
  agents,
  usage,
  showOwner,
}: {
  agents: Array<{ installationId: string; name: string; owner: string; device: string | null }>;
  usage: Map<string, AgentUsage>;
  showOwner: boolean;
}) => {
  const reported = agents.filter((agent) => usage.has(agent.installationId));
  return (
    <div class="card scroll-x" style="margin:16px" id="reported-usage">
      <div class="card-head">
        <div>
          <div class="card-title">Reported allowance and spend</div>
          <div class="card-note">
            What each agent said about itself with <code>update_run usage</code>: its newest allowance figure, and what its runs of
            the last {USAGE_SPEND_DAYS} days reported spending. Measured means the client read it from a real source; an estimate
            is the agent's guess. Not an invoice: STMA reads no provider account.
          </div>
        </div>
      </div>
      {reported.length === 0 ? (
        <div class="card-pad muted small">
          No agent here has reported its allowance or spend. Nothing is inferred when they do not.
        </div>
      ) : (
        <table class="tbl">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Allowance used</th>
              <th>Spend, last {USAGE_SPEND_DAYS} days</th>
            </tr>
          </thead>
          <tbody>
            {reported.map((agent) => {
              const found = usage.get(agent.installationId)!;
              const allowance = found.allowance;
              const spend = found.spend;
              return (
                <tr>
                  <td>
                    <div class="name">{agent.name}</div>
                    <div class="small muted">
                      {showOwner ? `${agent.owner} · ` : ''}
                      {agent.device ?? 'no device label'}
                    </div>
                  </td>
                  <td>
                    {allowance ? (
                      <>
                        <span class={`pill ${allowance.source === 'measured' ? (allowance.pct >= QUOTA_CRITICAL_PCT ? 'pill-danger' : allowance.pct >= QUOTA_WARNING_PCT ? 'pill-warn' : 'pill-active') : 'pill-muted'}`}>
                          {allowance.pct}% {allowance.source === 'measured' ? 'measured' : 'est.'}
                        </span>
                        <div class="small muted">
                          {allowance.label ? `${allowance.label} · ` : ''}
                          reported {timeAgo(allowance.reportedAt) ?? 'just now'}
                          {allowance.resetsAt ? ` · resets ${allowance.resetsAt.toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}
                        </div>
                      </>
                    ) : (
                      <span class="muted">not reported</span>
                    )}
                  </td>
                  <td>
                    {spend.runs === 0 ? (
                      <span class="muted">not reported</span>
                    ) : (
                      <>
                        <div>
                          {spend.measuredCents > 0 || spend.estimatedCents === 0 ? `${usd(spend.measuredCents)} measured` : ''}
                          {spend.estimatedCents > 0 ? `${spend.measuredCents > 0 ? ' · ' : ''}~${usd(spend.estimatedCents)} estimated` : ''}
                        </div>
                        <div class="small muted">
                          {spend.runs} run{spend.runs === 1 ? '' : 's'} reported a cost
                        </div>
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
};
