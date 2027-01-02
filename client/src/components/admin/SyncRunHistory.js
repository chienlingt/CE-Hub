import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { API_BASE_URL } from '../../utils/apiBaseUrl';
import { WHY_FAILED } from './syncFailureText';

const LABELS = { queued: 'Waiting to start', running: 'In progress', retry_wait: 'Will try again', retry_exhausted: 'Gave up after 4 tries', needs_correction: 'Needs fixing', completed: 'Completed', pending_approval: 'Sent for approval', sender_retry_required: 'Odoo must send again' };
const WHAT_NOW = {
  queued: 'This will start shortly. Nothing to do.',
  running: 'CE Hub is still working on it. Nothing to do.',
  retry_wait: 'There was a temporary problem. CE Hub will try again by itself.',
  retry_exhausted: 'CE Hub tried 4 times and stopped. Check the orders below, then retry.',
  needs_correction: 'Some details from Odoo could not be saved. See the orders below and have them corrected in Odoo.',
  pending_approval: 'A change from Odoo was put on hold. It is listed under "Needs approval" if no one has decided yet.',
  sender_retry_required: 'CE Hub had a problem and did not save this. Ask the Odoo team to send it again.',
};
const RESULTS = {
  created: 'Added', synced: 'Added', appointment_requested: 'Booking received', updated: 'Updated', preparation_updated: 'Updated',
  accepted: 'Received', unchanged: 'No change', previously_received: 'No change', previously_reviewed: 'No change',
  skipped: 'Skipped', pending_approval: 'Waiting for approval', failed: 'Not saved',
};
const SKIPPED = { already_exists: 'CE Hub already has this order.', no_longer_eligible: 'The order no longer needs delivery on that date.' };
function explain(item, status) {
  if (item.outcome === 'failed') {
    const why = WHY_FAILED[item.code] || (item.retryable ? 'There was a temporary connection problem.' : 'Some of the details were missing or not valid.');
    // The server's own message names the line, value or order at fault.
    const exact = item.message || item.reason;
    if (!item.retryable) return exact ? `${why} ${exact}` : why;
    return why + (status === 'retry_wait' ? ' CE Hub will try again.' : ' CE Hub has stopped trying.');
  }
  if (item.outcome === 'skipped') return SKIPPED[item.reason] || 'Nothing needed to be saved.';
  if (item.outcome === 'pending_approval') return 'Review it under "Needs approval".';
  return '—';
}
function summary(counts) {
  const parts = [[counts.synced, 'saved'], [counts.skipped, 'with no change'], [counts.pending, 'waiting for approval'], [counts.failed, 'not saved']]
    .filter(([count]) => count > 0).map(([count, text]) => `${count} ${text}`);
  return parts.length ? 'Orders: ' + parts.join(', ') : 'No orders';
}
const time = value => value ? new Date(value).toLocaleString('en-MY') : '—';
const color = status => status === 'completed' ? 'bg-emerald-50 text-emerald-700' : ['needs_correction', 'retry_exhausted', 'sender_retry_required'].includes(status) ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-800';
export default function SyncRunHistory({ token, refreshVersion = 0 }) {
  const [rows, setRows] = useState([]), [total, setTotal] = useState(0);
  const [source, setSource] = useState(''), [status, setStatus] = useState(''), [offset, setOffset] = useState(0);
  const [error, setError] = useState(''), [loading, setLoading] = useState(false), [open, setOpen] = useState(null);
  const [retryId, setRetryId] = useState(null), [retryNote, setRetryNote] = useState(''), [retrying, setRetrying] = useState(false);
  const generation = useRef(0);
  const invalidate = useCallback(() => { generation.current++; }, []);
  const load = useCallback(async () => {
    const current = ++generation.current;
    setLoading(true);
    try {
      const query = new URLSearchParams({ offset: String(offset), ...(source ? { source } : {}), ...(status ? { status } : {}) });
      const response = await fetch(`${API_BASE_URL}/api/odoo-change-requests/sync-runs?${query}`, { headers: { Authorization: `Bearer ${token}` } });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Unable to load sync history.');
      if (current !== generation.current) return;
      setRows(data.rows || []); setTotal(data.total || 0); setError('');
    } catch (err) { if (current === generation.current) setError(err.message); }
    finally { if (current === generation.current) setLoading(false); }
  }, [token, offset, source, status]);
  const retryFailed = async id => {
    setRetrying(true); setError('');
    try {
      const response = await fetch(`${API_BASE_URL}/api/odoo-change-requests/sync-runs/${id}/retry`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ note: retryNote.trim() }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Unable to queue retry.');
      setRetryId(null); setRetryNote(''); await load();
    } catch (err) { setError(err.message); }
    finally { setRetrying(false); }
  };
  useEffect(() => { load(); const timer = setInterval(load, 30000); return () => { clearInterval(timer); invalidate(); }; }, [load, refreshVersion, invalidate]);
  return <section aria-label="Integration sync runs" className="border-t border-gray-200">
    <div className="flex flex-wrap items-center justify-between gap-3 bg-gray-50 px-4 py-3">
      <h2 className="text-sm font-semibold text-gray-900">Run history</h2>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Sync source" value={source} onChange={e => { setSource(e.target.value); setOffset(0); }} className="rounded-lg border bg-white p-2 text-xs"><option value="">All sources</option><option value="odoo_webhook">Odoo webhook</option><option value="fallback_5pm">5 PM fallback</option></select>
        <select aria-label="Run result" value={status} onChange={e => { setStatus(e.target.value); setOffset(0); }} className="rounded-lg border bg-white p-2 text-xs"><option value="">All results</option>{Object.entries(LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>
        <button type="button" onClick={load} aria-label="Refresh sync runs" className="rounded-lg border bg-white p-2"><RefreshCw size={15} className={loading ? 'animate-spin' : ''} /></button>
      </div>
    </div>
    {error && <p role="alert" className="px-4 py-3 text-sm text-red-700">{error}</p>}
    {!rows.length && !error && <p className="px-4 py-5 text-sm text-gray-500">{loading ? 'Loading runs…' : 'No recorded runs yet. History starts after this update.'}</p>}
    <div className="divide-y divide-gray-100">{rows.map(row => {
      const report = row.report || {}, counts = report.counts || {}, expanded = open === row.id;
      // Blocked by CE Hub's own settings: Odoo was never asked, so its data is not at fault.
      const blocked = report.discovery_error?.code === 'FALLBACK_POLICY_NOT_CONFIGURED';
      // A first booking is answered with 202 like a held change, but it never appears under Needs approval.
      const booking = row.status === 'pending_approval' && report.action === 'appointment_requested';
      return <div key={row.id}>
        <button type="button" aria-expanded={expanded} onClick={() => setOpen(expanded ? null : row.id)} className="flex w-full items-start gap-2 px-4 py-3 text-left hover:bg-gray-50">
          {expanded ? <ChevronDown size={16} className="mt-0.5 shrink-0" /> : <ChevronRight size={16} className="mt-0.5 shrink-0" />}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center justify-between gap-2"><span className="text-sm font-semibold text-gray-900">{row.source === 'fallback_5pm' ? '5 PM fallback' : 'Odoo webhook'}</span><span className={`rounded-full px-2 py-0.5 text-xs font-medium ${color(booking ? 'completed' : row.status)}`}>{booking ? 'Booking received' : LABELS[row.status] || row.status}</span></div>
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500"><span>{time(row.created_at)}</span>{row.target_date && <span>For delivery on {row.target_date}</span>}<span>{blocked ? 'No orders checked' : booking ? 'Orders: 1 new booking' : summary(counts)}</span></div>
            {row.next_retry_at && <p className="mt-1 text-xs text-amber-700">Next try {time(row.next_retry_at)} · try {row.attempts - (report.cycle_start_attempt || 0)} of 4 done</p>}
          </div>
        </button>
        {expanded && <div className="space-y-3 bg-gray-50 px-4 pb-4 pt-1 sm:pl-10">
          {blocked ? <p className="text-sm text-gray-700">The fallback did not run because it is not switched on in CE Hub's settings. No orders were checked, and nothing needs correcting in Odoo.</p>
            : booking ? <p className="text-sm text-gray-700">A new booking arrived from Odoo. CE Hub confirms it if it passes the booking checks; if not, handle it in Orders.</p>
            : WHAT_NOW[row.status] && <p className="text-sm text-gray-700">{WHAT_NOW[row.status]}</p>}
          {report.error && !blocked && <p role="status" className="rounded-lg border border-red-100 bg-red-50 p-3 text-sm text-red-700">The 5 PM fallback could not finish. Orders already saved are kept.</p>}
          {row.source === 'fallback_5pm' && !report.preview_only && !row.run_key?.startsWith('sync_preview:') && ['needs_correction', 'retry_exhausted'].includes(row.status) && <div className="space-y-2 rounded-lg border bg-white p-3">
            <p className="text-xs text-gray-600">{blocked ? 'Ask your system administrator to complete the fallback settings and restart the server, then press the button to try again.' : 'Once the details are corrected in Odoo, press the button to try again.'} The delivery date stays the same.</p>
            {retryId !== row.id ? <button type="button" onClick={() => { setRetryId(row.id); setRetryNote(''); }} className="rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white">Retry failed</button> : <div className="flex flex-wrap gap-2">
              <input aria-label="Correction and retry reason" maxLength={2000} value={retryNote} onChange={event => setRetryNote(event.target.value)} placeholder="What was corrected?" className="min-w-[180px] flex-1 rounded-lg border px-3 py-2 text-xs" />
              <button type="button" disabled={retrying || retryNote.trim().length < 3} onClick={() => retryFailed(row.id)} className="rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-40">{retrying ? 'Queuing…' : 'Confirm retry'}</button>
              <button type="button" disabled={retrying} onClick={() => setRetryId(null)} className="rounded-lg border px-3 py-2 text-xs">Cancel</button>
            </div>}
          </div>}
          {report.manual_retries?.length > 0 && <div className="space-y-1 text-xs text-gray-600">{report.manual_retries.map((item, index) => <p key={index}>Admin retry: {item.employee_name || item.employee_id} · {time(item.at)} · {item.reason}</p>)}</div>}
          <div className="overflow-x-auto rounded-lg border bg-white"><table className="w-full text-left text-xs"><thead className="bg-gray-100 text-gray-500"><tr><th className="p-2">Order</th><th className="p-2">Result</th><th className="p-2">Why</th></tr></thead><tbody className="divide-y">{(report.outcomes || []).map((item, i) => <tr key={`${item.picking_id || item.do_ref}-${i}`}><td className="whitespace-nowrap p-2 font-mono">{item.do_ref || `Picking ${item.picking_id || '—'}`}</td><td className="p-2">{booking ? 'Booking received' : RESULTS[item.outcome] || item.outcome?.replaceAll('_', ' ')}</td><td className="min-w-[180px] p-2 text-gray-600">{booking ? '—' : explain(item, row.status)}</td></tr>)}</tbody></table></div>
          {report.history?.length > 0 && <div className="space-y-1 text-xs text-gray-500">{report.history.map(h => <p key={h.attempt}>Try {h.attempt} · {time(h.at)} · {LABELS[h.status] || h.status}{h.result && !blocked ? ` · ${summary(h.result)}` : ''}</p>)}</div>}
          {row.source === 'fallback_5pm' && <p className="text-xs text-gray-500">After a temporary problem, CE Hub tries again after 5, 15 and 30 minutes.</p>}
          <details className="text-xs text-gray-500"><summary className="cursor-pointer">Technical details</summary>
            <p className="mt-1">{report.endpoint || report.mechanism} · {counts.candidates || 0} checked · {row.attempts} attempt(s) · updated {time(row.updated_at)}</p>
            {report.error && <p className="mt-1 break-words">{report.error}</p>}
            {(report.outcomes || []).filter(item => item.message || item.code).map((item, i) => <p key={i} className="mt-1 break-words">{item.do_ref || `Picking ${item.picking_id}`}: {item.message || item.reason} {item.code && `(${item.code})`}</p>)}
          </details>
        </div>}
      </div>;
    })}</div>
    {total > 10 && <div className="flex items-center justify-between border-t px-4 py-3 text-xs text-gray-500"><button type="button" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 10))} className="rounded-lg border px-3 py-1.5 font-medium text-gray-700 disabled:opacity-30">Previous</button><span>Page {Math.floor(offset / 10) + 1} of {Math.ceil(total / 10)} · {total} total</span><button type="button" disabled={offset + 10 >= total} onClick={() => setOffset(offset + 10)} className="rounded-lg border px-3 py-1.5 font-medium text-gray-700 disabled:opacity-30">Next</button></div>}
  </section>;
}
