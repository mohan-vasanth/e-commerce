import React, { useEffect, useState } from 'react';
import { api } from './api.js';
import Results from './Results.jsx';
import { fmtMs, Badge } from './ui.jsx';

const NAMES = { smoke: 'Smoke', low: 'Low load', threshold: 'Threshold', gradual: 'Gradual', spike: 'Spike', stability: 'Steady load', custom: 'Custom' };

export default function Reports() {
  const [rows, setRows] = useState(null); const [sel, setSel] = useState(null);
  const load = () => api.history().then((d) => setRows(d.runs)).catch(() => setRows([]));
  useEffect(() => { load(); }, []);
  if (sel) return <div><button className="btn" onClick={() => setSel(null)}>← Back to all tests</button><Results runId={sel} onClose={() => setSel(null)} /></div>;
  return (
    <section className="card">
      <div className="row between"><h2>Past tests</h2><button className="btn" onClick={load}>Refresh</button></div>
      {!rows ? <p className="muted">Loading...</p> : !rows.length ? <p className="muted">No tests yet. Finished tests appear here with their results and downloadable reports.</p> : (
        <div className="scroll"><table><thead><tr><th>When</th><th>Test</th><th>Users</th><th>OK</th><th>Failed</th><th>Avg page load</th><th>Status</th><th>Result</th><th></th></tr></thead><tbody>
          {rows.map((h) => (
            <tr key={h.id}><td>{new Date(h.started_at).toLocaleString()}</td><td>{NAMES[h.test_type] || h.test_type}</td><td>{h.users}</td><td>{h.successful}</td><td>{h.failed}</td><td>{h.avg_page_load_ms == null ? '-' : fmtMs(Math.round(h.avg_page_load_ms))}</td>
              <td><Badge kind={h.status}>{h.status}</Badge></td><td>{h.result ? <Badge kind={h.result}>{h.result}</Badge> : '-'}</td>
              <td>{['completed', 'failed', 'stopped'].includes(h.status) && <button className="btn" onClick={() => setSel(h.id)}>View results</button>}</td></tr>))}</tbody></table></div>)}
    </section>
  );
}
