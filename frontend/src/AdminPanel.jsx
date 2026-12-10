import { useCallback, useEffect, useState } from 'react';
import { api, timeAgo } from './api.js';

/** Moderator view: reports (with map locations), and user bans. */
export default function AdminPanel({ onShowZone, onClose, toast, onChanged }) {
  const [status, setStatus] = useState('open');
  const [reports, setReports] = useState([]);
  const [stats, setStats] = useState(null);
  const [q, setQ] = useState('');
  const [users, setUsers] = useState([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [r, s] = await Promise.all([api('/admin/reports', { params: { status } }), api('/admin/stats')]);
      setReports(r.reports);
      setStats(s);
    } catch (err) {
      toast(err.message, 'error');
    }
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadUsers = useCallback(async () => {
    const r = await api('/admin/users', { params: { q } }).catch(() => ({ users: [] }));
    setUsers(r.users);
  }, [q]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { loadUsers(); }, [loadUsers]);

  async function act(fn, msg) {
    setBusy(true);
    try {
      await fn();
      toast(msg);
      await Promise.all([load(), loadUsers()]);
      onChanged?.();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel admin">
      <button className="close" onClick={onClose} aria-label="Close">×</button>
      <h2>Moderation</h2>
      {stats && (
        <div className="stats">
          <div><strong>{stats.open_reports}</strong><span>open reports</span></div>
          <div><strong>{stats.active_zones}</strong><span>active zones</span></div>
          <div><strong>{stats.users}</strong><span>users</span></div>
          <div><strong>{stats.banned_users}</strong><span>banned</span></div>
        </div>
      )}

      <div className="tabs">
        {['open', 'resolved', 'dismissed'].map((s) => (
          <button key={s} className={status === s ? 'on' : ''} onClick={() => setStatus(s)}>{s[0].toUpperCase() + s.slice(1)}</button>
        ))}
      </div>

      {reports.length === 0 && <p className="muted">No {status} reports.</p>}
      <ul className="reports">
        {reports.map((r) => (
          <li key={r.id} className="report">
            <div className="report-head">
              <strong>{r.claim_name || 'Deleted zone'}</strong>
              <span className="muted small">{timeAgo(r.created_at)} · by {r.reporter || 'unknown'}</span>
            </div>
            <p className="reason">“{r.reason}”</p>
            <div className="muted small">
              Owner: {r.claim_owner || '—'}
              {r.track_name && <> · Reported song: <em>{r.track_name}</em>, picked by {r.track_set_by || '—'}{r.track_set_by_banned && ' (banned)'}</>}
            </div>
            {r.claim_id && r.current_track_id !== r.track_id && r.track_id && (
              <div className="small ok">The reported song is no longer playing.</div>
            )}
            {r.admin_note && <div className="small">Note: {r.admin_note}</div>}
            <div className="row-actions wrap">
              {r.claim_id && (
                <button className="btn small" onClick={() => onShowZone({ id: r.claim_id, lat: r.center_lat, lng: r.center_lng })}>📍 Show on map</button>
              )}
              {status === 'open' && (
                <>
                  {r.claim_id && r.current_track_id && (
                    <button className="btn small danger" disabled={busy} onClick={() => act(() => api(`/admin/claims/${r.claim_id}/clear-song`, { method: 'POST' }), 'Song removed')}>Remove song</button>
                  )}
                  {r.track_set_by_id && !r.track_set_by_banned && (
                    <button className="btn small danger" disabled={busy} onClick={() => act(() => api(`/admin/users/${r.track_set_by_id}/ban`, { method: 'POST' }), `${r.track_set_by} banned`)}>Ban {r.track_set_by}</button>
                  )}
                  {r.claim_id && r.open_requests > 0 && (
                    <button className="btn small danger" disabled={busy} onClick={() => act(() => api(`/admin/claims/${r.claim_id}/clear-requests`, { method: 'POST' }), 'Requests cleared')}>Clear {r.open_requests} request{r.open_requests > 1 ? 's' : ''}</button>
                  )}
                  <button className="btn small accent" disabled={busy} onClick={() => {
                    const note = window.prompt('Note (optional)') ?? '';
                    act(() => api(`/admin/reports/${r.id}/resolve`, { method: 'POST', body: { note } }), 'Report resolved');
                  }}>Resolve</button>
                  <button className="btn small ghost" disabled={busy} onClick={() => act(() => api(`/admin/reports/${r.id}/dismiss`, { method: 'POST' }), 'Report dismissed')}>Dismiss</button>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>

      <h3>Users</h3>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search usernames" />
      <ul className="users">
        {users.map((u) => (
          <li key={u.id}>
            <span>
              <strong>{u.username}</strong> {u.role === 'admin' && <span className="badge">admin</span>}
              {u.banned && <span className="badge banned">banned</span>}
              <span className="muted small"> · {u.active_zones} zone{u.active_zones === 1 ? '' : 's'}</span>
            </span>
            {u.role !== 'admin' && (
              <button className={`btn small ${u.banned ? '' : 'danger'}`} disabled={busy}
                onClick={() => act(() => api(`/admin/users/${u.id}/${u.banned ? 'unban' : 'ban'}`, { method: 'POST' }), u.banned ? `${u.username} unbanned` : `${u.username} banned`)}>
                {u.banned ? 'Unban' : 'Ban'}
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
