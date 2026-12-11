import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';

let statusPromise;
const getStatus = () => (statusPromise ??= api('/music/status').catch(() => ({ spotifySearch: false })));

/** Search Spotify (or paste a track link) and pick a track. */
/**
 * `albums`: also accept album links (for profile favorites, not zone songs).
 * `playlists`: search playlists instead of songs (for zone playlists).
 */
export default function TrackSearch({ actionLabel, onPick, busy, albums = false, playlists = false }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [searchEnabled, setSearchEnabled] = useState(true);

  useEffect(() => {
    getStatus().then((s) => setSearchEnabled(s.spotifySearch));
  }, []);

  const seq = useRef(0); // ignore answers to searches that were overtaken by newer ones

  async function search(e, text = q) {
    e?.preventDefault();
    if (!text.trim()) return;
    const mine = ++seq.current;
    setLoading(true);
    setError('');
    try {
      const { tracks } = await api('/music/search', { params: { q: text, albums: albums ? 1 : undefined, playlists: playlists ? 1 : undefined } });
      if (mine !== seq.current) return;
      setResults(tracks);
      if (!tracks.length) setError('No results');
    } catch (err) {
      if (mine !== seq.current) return;
      setError(err.message);
      setResults([]);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }

  // With Spotify search on, results update as you type (links still need Find).
  useEffect(() => {
    const text = q.trim();
    if (!searchEnabled || text.length < 3 || /spotify[.:]/.test(text)) return undefined;
    const t = setTimeout(() => search(null, text), 500); // wait for a pause in typing to save quota
    return () => clearTimeout(t);
  }, [q, searchEnabled]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="track-search">
      <form onSubmit={search} className="row">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={playlists
            ? (searchEnabled ? 'Search playlists or paste a playlist link' : 'Paste a Spotify playlist link')
            : searchEnabled
              ? `Search Spotify or paste a song${albums ? '/album' : ''} link`
              : `Paste a Spotify song${albums ? ' or album' : ''} link`}
        />
        <button className="btn" disabled={loading || !q.trim()}>{loading ? '…' : 'Find'}</button>
      </form>
      {!searchEnabled && (
        <p className="hint">In Spotify, use Share → {playlists ? 'Copy link to playlist' : 'Copy Song Link'}, then paste it here.</p>
      )}
      {error && <p className="error">{error}</p>}
      <ul className="track-list">
        {results.map((t) => (
          <li key={t.id} className="track-row">
            {t.image ? <img src={t.image} alt="" /> : <div className="art-ph">♪</div>}
            <div className="track-meta">
              <div className="track-name">{t.name}</div>
              <div className="track-artist">{t.kind === 'album' ? 'Album' : t.kind === 'playlist' ? 'Playlist' : ''}{(t.kind === 'album' || t.kind === 'playlist') && t.artist ? ' · ' : ''}{t.artist}</div>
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
      {results.length > 0 && <p className="hint attribution">Song info and artwork from Spotify</p>}
    </div>
  );
}
