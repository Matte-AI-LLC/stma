import type { PolicyDocument } from '@bridge/shared';
import { clients, previewPolicy, type PreviewClient } from '../domain/policyPreview';

export const PolicyPreview = ({ document }: { document: PolicyDocument }) => (
  <details class="wk-report" data-client-policy-preview>
    <summary>Preview client rules</summary>
    <p class="small muted">Read-only. Check each approximation against local settings. Previewing a rule neither installs it nor records a policy receipt.</p>
    <p class="small">In a deny line, use <code>mcp: mcp__tracker__update(state:closed)</code> for a Claude Code argument preview. Keep secret values out of policy.</p>
    {(Object.keys(clients) as PreviewClient[]).map((client) => {
      const preview = previewPolicy(document, client);
      return <details class="card-pad">
        <summary>{clients[client]} · {preview.lines.filter((row) => row.coverage === 'partial' || row.coverage === 'unsupported').length} limitations</summary>
        {preview.output ? <><b>{client === 'codex' ? 'requirements.toml' : client === 'claude-code' ? 'settings.json' : 'config.toml'}</b>
          <pre style="white-space:pre-wrap;overflow-wrap:anywhere">{preview.output}</pre></> : <p>No native settings generated.</p>}
        {preview.argv.length ? <><b>Claude Code arguments</b><pre style="white-space:pre-wrap">{JSON.stringify(preview.argv)}</pre></> : null}
        <div class="scroll-x"><table class="tbl">
          <thead><tr><th>Rule</th><th>Coverage</th><th>Limit</th></tr></thead>
          <tbody>{preview.lines.map((row) => <tr><td style="white-space:normal;overflow-wrap:anywhere">{row.rule}</td>
            <td>{row.coverage}</td><td style="white-space:normal">{row.note}</td></tr>)}</tbody>
        </table></div>
      </details>;
    })}
  </details>
);
