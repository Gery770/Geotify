import { useCallback, useEffect, useRef, useState } from 'react';
import { api, timeLeft } from './api.js';
import Avatar from './Avatar.jsx';
import TrackSearch from './TrackSearch.jsx';
import SpotifyHint from './SpotifyHint.jsx';

/** Center-crop an image file to a 256x256 JPEG data URL. */
function resizeImage(file, size = 256) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const side = Math.min(img.width, img.height);
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      canvas.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Couldn't read that image"));
    };
    img.src = url;
  });
}

function Stat({ value, label, hot }) {
  return (
    <div className={`stat ${hot ? 'hot' : ''}`}>
      <strong>{value}</strong>
      <span>{label}</span>
    </div>
  );
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export default function ProfileModal({ userId, me, onClose, onShowZone, onUserUpdated, onLogout, toast }) {
  const [profile, setProfile] = useState(null);
  const [zoneStats, setZoneStats] = useState(null);
  const [musicStats, setMusicStats] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState(null); // 'edit' | 'password' | 'favorite'
  const [bio, setBio] = useState('');
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const fileRef = useRef(null);

  const isMe = me?.id === userId;
  const viewerIsAdmin = me?.role === 'admin';

  const load = useCallback(async () => {
    try {
      // Three services each own part of a profile; ask them in parallel.
      const [p, z, m] = await Promise.all([
        api(`/auth/users/${userId}`),
        api(`/claims/users/${userId}/stats`).catch(() => null),
        api(`/music/users/${userId}/stats`).catch(() => null),
      ]);
      setProfile(p.profile);
      setZoneStats(z);
      setMusicStats(m);
    } catch (err) {
      setError(err.message);
    }
  }, [userId]);

  useEffect(() => {
    setProfile(null);
    setTab(null);
    load();
  }, [load]);

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function run(fn, success) {
    setBusy(true);
    try {
      const r = await fn();
      if (success) toast(success);
      await load();
      return r;
    } catch (err) {
      toast(err.message, 'error');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function onPickFile(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) return toast('Pick an image file', 'error');
    await run(async () => {
      const image = await resizeImage(file);
      const { avatarVersion } = await api('/auth/me/avatar', { method: 'PUT', body: { image } });
      onUserUpdated({ avatarVersion });
    }, 'Profile picture updated');
  }

  const fav = musicStats?.favorite;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal profile">
        <button type="button" className="close" onClick={onClose} aria-label="Close">×</button>
        {error && <p className="error">{error}</p>}
        {!profile && !error && <p className="muted">Loading…</p>}
        {profile && (
          <>
            <div className="profile-head">
              <div className="avatar-wrap">
                <Avatar user={profile} size={84} />
                {isMe && (
                  <button className="avatar-edit" title="Change profile picture" disabled={busy} onClick={() => fileRef.current?.click()}>✎</button>
                )}
                <input ref={fileRef} type="file" accept="image/*" hidden onChange={onPickFile} />
              </div>
              <div className="profile-id">
                <h2>
                  {profile.username}
                  {profile.role === 'admin' && <span className="badge">admin</span>}
                  {profile.banned && <span className="badge banned">banned</span>}
                </h2>
                <p className="muted small">Member since {new Date(profile.memberSince).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</p>
                {profile.bio ? <p className="bio">{profile.bio}</p> : isMe && <p className="muted small">Add a bio so people know who's playing what.</p>}
              </div>
            </div>

            <div className="streak">
              <span className="flame">🔥</span>
              <div>
                <strong>{plural(profile.streak.current, 'day')}</strong> in a row
                <div className="muted small">Longest streak: {plural(profile.streak.longest, 'day')}</div>
              </div>
            </div>

            <div className="stats-grid">
              <Stat value={profile.streak.daysPlayed} label="days played" />
              <Stat value={zoneStats?.zonesClaimed ?? '–'} label="zones claimed" />
              <Stat value={zoneStats?.activeZones.length ?? '–'} label="active zones" />
              <Stat value={musicStats?.upvotesReceived ?? '–'} label="upvotes received" hot />
              <Stat value={musicStats?.songsPlayed ?? '–'} label="songs played" />
              <Stat value={musicStats?.takeoversWon ?? '–'} label="takeovers won" />
            </div>

            <section>
              <h3>{fav?.kind === 'album' ? 'Favorite album' : 'Favorite song'}</h3>
              {fav ? (
                <>
                <iframe
                  className="player"
                  title="Favorite on Spotify"
                  src={`https://open.spotify.com/embed/${fav.kind}/${fav.id}?utm_source=generator&theme=0`}
                  height={fav.kind === 'album' ? 152 : 80}
                  allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"
                  loading="lazy"
                />
                <SpotifyHint />
                </>
              ) : (
                <p className="muted small">{isMe ? 'Pick a song or album that sums you up.' : 'Nothing picked yet.'}</p>
              )}
            </section>

            {zoneStats?.activeZones.length > 0 && (
              <section>
                <h3>{isMe ? 'Your zones' : 'Their zones'}</h3>
                <ul className="zone-list">
                  {zoneStats.activeZones.map((z) => (
                    <li key={z.id}>
                      <button className="link" onClick={() => onShowZone({ id: z.id, lat: z.center_lat, lng: z.center_lng })}>{z.name}</button>
                      <span className="muted small">{z.current_track_name ? `♪ ${z.current_track_name} · ` : ''}{timeLeft(z.expires_at)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {isMe && (
              <section className="settings">
                <div className="tabs">
                  <button className={tab === 'edit' ? 'on' : ''} onClick={() => { setBio(profile.bio); setTab(tab === 'edit' ? null : 'edit'); }}>Edit profile</button>
                  <button className={tab === 'favorite' ? 'on' : ''} onClick={() => setTab(tab === 'favorite' ? null : 'favorite')}>{fav ? 'Change favorite' : 'Pick favorite'}</button>
                  <button className={tab === 'password' ? 'on' : ''} onClick={() => setTab(tab === 'password' ? null : 'password')}>Password</button>
                </div>

                {tab === 'edit' && (
                  <div className="form">
                    <div className="row">
                      <button className="btn small" disabled={busy} onClick={() => fileRef.current?.click()}>Upload picture</button>
                      {profile.avatarVersion && (
                        <button className="btn small ghost" disabled={busy} onClick={() => run(async () => {
                          await api('/auth/me/avatar', { method: 'DELETE' });
                          onUserUpdated({ avatarVersion: null });
                        }, 'Picture removed')}>Remove picture</button>
                      )}
                    </div>
                    <label>
                      Bio
                      <textarea rows={2} maxLength={160} value={bio} onChange={(e) => setBio(e.target.value)} placeholder="Barista at Bean There. Lo-fi all day." />
                    </label>
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={profile.showPresence}
                        disabled={busy}
                        onChange={(e) => run(() => api('/auth/me', { method: 'PATCH', body: { showPresence: e.target.checked } }),
                          e.target.checked ? "You'll show up in zones' Listening now lists" : "You're hidden from Listening now lists")}
                      />
                      Show me in "Listening now" when I'm in a zone
                    </label>
                    <button className="btn accent" disabled={busy} onClick={() => run(() => api('/auth/me', { method: 'PATCH', body: { bio } }), 'Profile saved').then((r) => r !== false && setTab(null))}>Save</button>
                  </div>
                )}

                {tab === 'favorite' && (
                  <div className="form">
                    <TrackSearch
                      albums
                      actionLabel="Pick"
                      busy={busy}
                      onPick={(t) => run(() => api('/music/me/favorite', { method: 'PUT', body: { kind: t.kind || 'track', id: t.id } }), `Favorite set: ${t.name}`)
                        .then((r) => { if (r !== false) setTab(null); return r; })}
                    />
                    {fav && (
                      <button className="btn small ghost" disabled={busy} onClick={() => run(() => api('/music/me/favorite', { method: 'DELETE' }), 'Favorite cleared')}>Clear favorite</button>
                    )}
                  </div>
                )}

                {tab === 'password' && (
                  <form
                    className="form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (pw.next !== pw.confirm) return toast("The new passwords don't match", 'error');
                      run(() => api('/auth/me/password', { method: 'PUT', body: { currentPassword: pw.current, newPassword: pw.next } }), 'Password changed')
                        .then((r) => { if (r !== false) { setPw({ current: '', next: '', confirm: '' }); setTab(null); } });
                    }}
                  >
                    <input type="password" placeholder="Current password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
                    <input type="password" placeholder="New password (6+ characters)" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
                    <input type="password" placeholder="Confirm new password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
                    <button className="btn accent" disabled={busy || !pw.current || !pw.next}>Change password</button>
                  </form>
                )}

                <button className="btn small ghost logout" onClick={onLogout}>Log out</button>
              </section>
            )}

            {viewerIsAdmin && !isMe && profile.role !== 'admin' && (
              <section className="footer-actions">
                <button
                  className={`btn small ${profile.banned ? '' : 'danger'}`}
                  disabled={busy}
                  onClick={() => run(() => api(`/admin/users/${profile.id}/${profile.banned ? 'unban' : 'ban'}`, { method: 'POST' }),
                    profile.banned ? `${profile.username} unbanned` : `${profile.username} banned`)}
                >
                  {profile.banned ? 'Unban user' : 'Ban user'}
                </button>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
