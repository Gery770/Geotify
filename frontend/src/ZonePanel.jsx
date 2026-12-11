import { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { api, locParams, timeLeft, timeAgo } from './api.js';
import TrackSearch from './TrackSearch.jsx';
import Avatar from './Avatar.jsx';
import SpotifyEmbed from './SpotifyEmbed.jsx';

function Vote({ value, score, onVote, disabled, title }) {
  return (
    <div className="vote" title={title}>
      <button className={`vote-btn up ${value === 1 ? 'on' : ''}`} disabled={disabled} onClick={() => onVote(value === 1 ? 0 : 1)} aria-label="Upvote">▲</button>
      <span className={`score ${score > 0 ? 'pos' : score < 0 ? 'neg' : ''}`}>{score}</span>
      <button className={`vote-btn down ${value === -1 ? 'on' : ''}`} disabled={disabled} onClick={() => onVote(value === -1 ? 0 : -1)} aria-label="Downvote">▼</button>
    </div>
  );
}

function QrBlock({ claim }) {
  const [src, setSrc] = useState('');
  const link = `${window.location.origin}/?zone=${claim.id}`;
  useEffect(() => {
    QRCode.toDataURL(link, { width: 480, margin: 2 }).then(setSrc);
  }, [link]);
  return (
    <div className="qr">
      {src && <img src={src} alt={`QR code for ${claim.name}`} />}
      <div>
        <p>Print this for your tables. Scanning it opens <strong>{claim.name}</strong> in Geotify.</p>
        <a className="btn small" href={src} download={`geotify-${claim.id}-qr.png`}>Download PNG</a>
      </div>
    </div>
  );
}

export default function ZonePanel({ claimId, user, location, quota, onClose, onChanged, toast, requireLogin, onOpenProfile, onPlayback }) {
  const [claim, setClaim] = useState(null);
  const [inside, setInside] = useState(false);
  const [now, setNow] = useState(null);
  const [requests, setRequests] = useState([]);
  const [listeners, setListeners] = useState([]);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState(null); // 'song' | 'edit' | 'qr' | 'request'
  const [tagline, setTagline] = useState('');
  const [extendDays, setExtendDays] = useState(7);

  // The song and the playlist each have a player; you're "playing" if either is.
  const playingRef = useRef({ song: false, playlist: false });
  const reportPlayback = (which) => ({ playing }) => {
    playingRef.current[which] = playing;
    onPlayback?.({ playing: playingRef.current.song || playingRef.current.playlist });
  };
  const [notFound, setNotFound] = useState(false);

  const isOwner = user && claim && claim.owner_id === user.id;
  const isAdmin = user?.role === 'admin';
  const canManage = isOwner || isAdmin;
  const canAct = Boolean(user) && inside; // admins too: teleport into the zone to act in it

  const load = useCallback(async () => {
    try {
      const params = locParams(location);
      const [c, n, r, l] = await Promise.all([
        api(`/claims/${claimId}`, { params }),
        api(`/music/claims/${claimId}/now`, { params }).catch(() => null),
        api(`/music/claims/${claimId}/requests`).catch(() => ({ requests: [] })),
        api(`/music/claims/${claimId}/listeners`).catch(() => ({ listeners: [] })),
      ]);
      setListeners(l.listeners);
      setClaim(c.claim);
      setInside(c.inside);
      setNow(n);
      setRequests(r.requests);
      setNotFound(false);
    } catch (err) {
      if (err.status === 404) setNotFound(true);
    }
  }, [claimId, location?.lat, location?.lng, user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setTab(null);
    setClaim(null);
  }, [claimId]);

  useEffect(() => {
    load();
    const t = setInterval(load, 8000);
    return () => clearInterval(t);
  }, [load]);

  async function run(fn, success) {
    if (!user) return requireLogin();
    setBusy(true);
    try {
      const result = await fn();
      if (success) toast(typeof success === 'function' ? success(result) : success);
      await load();
      onChanged?.();
      return result;
    } catch (err) {
      toast(err.message, 'error');
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (notFound) {
    return (
      <div className="panel zone">
        <button className="close" onClick={onClose} aria-label="Close">×</button>
        <p className="muted">This zone has expired or was removed.</p>
      </div>
    );
  }
  if (!claim) return <div className="panel zone"><p className="muted">Loading…</p></div>;

  const expired = new Date(claim.expires_at) <= new Date();
  const track = now?.track;

  return (
    <div className="panel zone">
      <button className="close" onClick={onClose} aria-label="Close">×</button>
      <div className="zone-head">
        <h2>{claim.name}</h2>
        {claim.tagline && <p className="tagline">{claim.tagline}</p>}
        <div className="meta">
          <span>by <button className="link name" onClick={() => onOpenProfile(claim.owner_id)}>{claim.owner}</button>{isOwner && ' (you)'}</span>
          {claim.permanent
            ? <span className="badge permanent" title="Set by an admin. This zone never expires.">∞ Permanent</span>
            : <span className={expired ? 'error' : ''}>{timeLeft(claim.expires_at)}</span>}
          <span className={`badge ${inside ? 'here' : ''}`}>{inside ? "You're here" : 'Not here'}</span>
        </div>
      </div>

      <section className="listeners">
        <h3>Listening now <span className="muted">({listeners.length})</span></h3>
        {listeners.length === 0 ? (
          <p className="muted small">Nobody's here right now.</p>
        ) : (
          <ul className="listener-list">
            {listeners.map((p) => (
              <li key={p.id}>
                <button className={`listener ${p.playing ? 'playing' : ''}`} onClick={() => onOpenProfile(p.id)}
                  title={`${p.username}${p.playing ? ' is playing music here' : ' is here'}. View profile`}>
                  <span className="avatar-ring">
                    <Avatar user={p} size={40} />
                    {p.playing && <span className="eq" aria-label="playing"><i /><i /><i /></span>}
                  </span>
                  <span>{p.id === user?.id ? 'You' : p.username}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="now">
        <h3>Now playing {now?.locked && <span className="badge song-lock" title="An admin locked this song in. No requests or takeovers.">🔐 Locked in</span>}</h3>
        {track ? (
          <>
            <div className="track-row big">
              {track.image ? <img src={track.image} alt="" /> : <div className="art-ph">♪</div>}
              <div className="track-meta">
                <div className="track-name">{track.name}</div>
                <div className="track-artist">{track.artist}</div>
                {claim.current_set_by && <div className="muted small">picked by {claim.current_set_by} · {timeAgo(claim.current_set_at)}</div>}
              </div>
              <Vote
                value={now.myVote}
                score={now.score}
                disabled={!canAct || busy}
                title={canAct ? 'Vote on this song' : 'Be inside the zone to vote'}
                onVote={(v) => run(() => api(`/music/claims/${claimId}/vote`, { method: 'POST', body: { value: v, ...locParams(location) } }))}
              />
            </div>
            {now.canPlay ? (
              <SpotifyEmbed id={track.id} title={`${track.name} on Spotify`} onPlayback={reportPlayback('song')} />
            ) : (
              <p className="locked">🔒 Walk into this zone to listen.</p>
            )}
          </>
        ) : (
          <p className="muted">No song yet. {canManage ? 'Pick one below.' : 'Request one!'}</p>
        )}
      </section>

      {now?.playlist && (
        <section className="playlist">
          <h3>Zone playlist</h3>
          {now.canPlay ? (
            <SpotifyEmbed kind="playlist" id={now.playlist.id} height={352} title={`${now.playlist.name} on Spotify`} onPlayback={reportPlayback('playlist')} />
          ) : (
            <p className="locked">🔒 {now.playlist.name}: walk into this zone to listen.</p>
          )}
        </section>
      )}

      {canManage && (
        <section className="tools">
          <div className="tabs">
            {(!now?.locked || isAdmin) && (
              <button className={tab === 'song' ? 'on' : ''} onClick={() => setTab(tab === 'song' ? null : 'song')}>Set song</button>
            )}
            <button className={tab === 'playlist' ? 'on' : ''} onClick={() => setTab(tab === 'playlist' ? null : 'playlist')}>Set playlist</button>
            {isOwner && <button className={tab === 'edit' ? 'on' : ''} onClick={() => { setTagline(claim.tagline); setTab(tab === 'edit' ? null : 'edit'); }}>Tagline</button>}
            {isOwner && <button className={tab === 'qr' ? 'on' : ''} onClick={() => setTab(tab === 'qr' ? null : 'qr')}>QR code</button>}
            {isOwner && !claim.permanent && (
              <button
                disabled={busy || (quota && !quota.unlimited && quota.remaining <= 0)}
                title={quota && !quota.unlimited ? `${quota.remaining} of ${quota.limit} claims left today` : ''}
                onClick={() => run(() => api(`/claims/${claimId}/reclaim`, { method: 'POST' }), 'Zone reclaimed for another 48 hours')}
              >
                Reclaim{quota && !quota.unlimited ? ` (${quota.remaining} left)` : ''}
              </button>
            )}
          </div>
          {tab === 'song' && (
            <TrackSearch
              actionLabel="Play here"
              busy={busy}
              onPick={(t) => run(() => api(`/music/claims/${claimId}/song`, { method: 'PUT', body: { trackId: t.id } }), `Now playing: ${t.name}`)}
            />
          )}
          {tab === 'edit' && (
            <form
              className="row"
              onSubmit={(e) => {
                e.preventDefault();
                run(() => api(`/claims/${claimId}`, { method: 'PATCH', body: { tagline } }), 'Tagline updated');
              }}
            >
              <input value={tagline} maxLength={140} onChange={(e) => setTagline(e.target.value)} placeholder="e.g. SONG OF THE DAY ☕" />
              <button className="btn accent" disabled={busy}>Save</button>
            </form>
          )}
          {tab === 'qr' && <QrBlock claim={claim} />}
          {tab === 'playlist' && (
            <div className="stack">
              <p className="hint">A playlist people can play here, next to the voted song. It has to be public.</p>
              <TrackSearch
                playlists
                actionLabel="Use"
                busy={busy}
                onPick={(p) => run(() => api(`/music/claims/${claimId}/playlist`, { method: 'PUT', body: { id: p.id } }), (r) => `Playlist set: ${r.playlist.name}`)
                  .then((r) => { if (r !== false) setTab(null); return r; })}
              />
              {now?.playlist && (
                <button type="button" className="btn small ghost" disabled={busy}
                  onClick={() => run(() => api(`/music/claims/${claimId}/playlist`, { method: 'PUT', body: { link: null } }), 'Playlist removed').then((r) => r !== false && setTab(null))}>
                  Remove "{now.playlist.name}"
                </button>
              )}
            </div>
          )}
        </section>
      )}

      <section className="requests">
        <div className="section-head">
          <h3>Requests <span className="muted">({requests.length})</span></h3>
          {user && !isOwner && !now?.locked && (
            <button className="btn small" disabled={!canAct} title={canAct ? '' : 'Be inside the zone to request'} onClick={() => setTab(tab === 'request' ? null : 'request')}>
              {tab === 'request' ? 'Cancel' : '+ Request'}
            </button>
          )}
        </div>
        {now?.locked && <p className="hint">This song is locked in by an admin, so requests are closed.</p>}
        {now && track && !now.locked && (
          <p className="hint">A request takes over automatically at <strong>{now.takeoverTarget}</strong> net votes.</p>
        )}
        {tab === 'request' && (
          <TrackSearch
            actionLabel="Request"
            busy={busy}
            onPick={(t) => run(async () => {
              const r = await api(`/music/claims/${claimId}/requests`, { method: 'POST', body: { trackId: t.id, ...locParams(location) } });
              setTab(null);
              return r;
            }, `Requested ${t.name}`)}
          />
        )}
        {requests.length === 0 && <p className="muted">No requests yet.</p>}
        <ul className="track-list">
          {requests.map((r) => (
            <li key={r.id} className="track-row">
              {r.track_image ? <img src={r.track_image} alt="" /> : <div className="art-ph">♪</div>}
              <div className="track-meta">
                <div className="track-name">{r.track_name}</div>
                <div className="track-artist">{r.track_artist}</div>
                <div className="muted small">by <button className="link name" onClick={() => onOpenProfile(r.requester_id)}>{r.requester}</button> · {timeAgo(r.created_at)}</div>
                <div className="row-actions">
                  {canManage && (
                    <>
                      <button className="link" disabled={busy} onClick={() => run(() => api(`/music/requests/${r.id}/accept`, { method: 'POST' }), `Now playing: ${r.track_name}`)}>Accept</button>
                      <button className="link" disabled={busy} onClick={() => run(() => api(`/music/requests/${r.id}/reject`, { method: 'POST' }), 'Request rejected')}>Reject</button>
                    </>
                  )}
                  {user && r.requester_id === user.id && (
                    <button className="link" disabled={busy} onClick={() => run(() => api(`/music/requests/${r.id}`, { method: 'DELETE' }), 'Request withdrawn')}>Withdraw</button>
                  )}
                </div>
              </div>
              <Vote
                value={r.my_vote}
                score={r.score}
                disabled={!canAct || busy}
                title={canAct ? 'Vote on this request' : 'Be inside the zone to vote'}
                onVote={(v) => run(
                  () => api(`/music/requests/${r.id}/vote`, { method: 'POST', body: { value: v, ...locParams(location) } }),
                  (res) => (res.tookOver ? `🎉 "${r.track_name}" took over!` : null),
                )}
              />
            </li>
          ))}
        </ul>
      </section>

      <section className="footer-actions">
        {isAdmin && (
          <>
            {!claim.permanent && (
              <form
                className="extend"
                title="Add days to this zone's timer"
                onSubmit={(e) => {
                  e.preventDefault();
                  run(() => api(`/claims/${claimId}/extend`, { method: 'POST', body: { days: Number(extendDays) } }),
                    (r) => `Extended by ${extendDays} day${Number(extendDays) === 1 ? '' : 's'}: ${timeLeft(r.claim.expires_at)}`);
                }}
              >
                <button className="btn small" disabled={busy || !(extendDays >= 1)}>＋ Extend</button>
                <input type="number" min={1} max={365} value={extendDays} onChange={(e) => setExtendDays(e.target.value)} aria-label="Days to add" />
                <span className="muted small">days</span>
              </form>
            )}
            <button
              className="btn small"
              disabled={busy || expired}
              title={claim.permanent ? 'Put this zone back on the normal 48-hour timer' : 'This zone will never expire'}
              onClick={() => run(() => api(`/claims/${claimId}/permanent`, { method: 'POST', body: { permanent: !claim.permanent } }),
                claim.permanent ? 'Zone is back on the normal timer' : 'Zone is now permanent')}
            >
              {claim.permanent ? 'Remove permanent' : '∞ Make permanent'}
            </button>
            <button
              className="btn small"
              disabled={busy || !track}
              title={now?.locked ? 'Allow requests and takeovers again' : 'Keep this song playing: closes requests and stops takeovers'}
              onClick={() => run(() => api(`/music/claims/${claimId}/lock`, { method: 'POST', body: { locked: !now?.locked } }),
                now?.locked ? 'Song unlocked' : 'Song locked in')}
            >
              {now?.locked ? 'Unlock song' : '🔐 Lock in song'}
            </button>
            <button className="btn small danger" disabled={busy || !track} onClick={() => run(() => api(`/admin/claims/${claimId}/clear-song`, { method: 'POST' }), 'Song removed')}>Remove song</button>
            <button className="btn small danger" disabled={busy || !requests.length} onClick={() => run(() => api(`/admin/claims/${claimId}/clear-requests`, { method: 'POST' }), 'Requests cleared')}>Clear requests</button>
          </>
        )}
        {(isOwner || isAdmin) && (
          <button
            className="btn small danger"
            disabled={busy}
            onClick={() => {
              if (window.confirm(`Delete the zone "${claim.name}"? This can't be undone.`)) {
                run(() => api(`/claims/${claimId}`, { method: 'DELETE' }), 'Zone deleted').then((ok) => ok !== false && onClose());
              }
            }}
          >
            {isOwner ? 'Release zone' : 'Delete zone'}
          </button>
        )}
        {user && !isOwner && (
          <button
            className="btn small ghost"
            disabled={busy}
            onClick={() => {
              const reason = window.prompt('What is wrong with this zone or its song?');
              if (reason) run(() => api('/admin/reports', { method: 'POST', body: { claimId, reason } }), 'Report sent to the moderators');
            }}
          >
            ⚑ Report
          </button>
        )}
      </section>
    </div>
  );
}
