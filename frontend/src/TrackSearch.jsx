import { useEffect, useState } from 'react';
import { api } from './api.js';

let statusPromise;
const getStatus = () => (statusPromise ??= api('/music/status').catch(() => ({ spotifySearch: false })));

/** Search Spotify (or paste a track link) and pick a track. */
/** `albums`: also accept album links (for profile favorites, not zone songs). */
export default function TrackSearch({ actionLabel, onPick, busy, albums = false }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [searchEnabled, setSearchEnabled] = useState(true);

  useEffect(() => {
    getStatus().then((s) => setSearchEnabled(s.spotifySearch));
  }, []);

  async function search(e) {
    e?.preventDefault();
    if (!q.trim()) return;
    setLoading(true);
    setError('');
    try {
      const { tracks } = await api('/music/search', { params: { q, albums: albums ? 1 : undefined } });
      setResults(tracks);
      if (!tracks.length) setError('No tracks found');
    } catch (err) {
      setError(err.message);
      setResults([]);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="track-search">
      <form onSubmit={search} className="row">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={searchEnabled
            ? `Search Spotify or paste a song${albums ? '/album' : ''} link`
            : `Paste a Spotify song${albums ? ' or album' : ''} link`}
        />
        <button className="btn" disabled={loading || !q.trim()}>{loading ? '…' : 'Find'}</button>
      </form>
      {!searchEnabled && (
        <p className="hint">In Spotify, use Share → Copy Song Link, then paste it here.</p>
      )}
      {error && <p className="error">{error}</p>}
      <ul className="track-list">
        {results.map((t) => (
          <li key={t.id} className="track-row">
            {t.image ? <img src={t.image} alt="" /> : <div className="art-ph">♪</div>}
            <div className="track-meta">
              <div className="track-name">{t.name}</div>
              <div className="track-artist">{t.kind === 'album' ? 'Album' : ''}{t.kind === 'album' && t.artist ? ' · ' : ''}{t.artist}</div>
            </div>
            <button
              className="btn small accent"
              disabled={busy}
              onClick={async () => {
                if ((await onPick(t)) !== false) {
                  setResults([]);
                  setQ('');
                }
              }}
            >
              {actionLabel}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
