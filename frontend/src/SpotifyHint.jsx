import { isPhone } from './device.js';

// Spotify's player decides by itself whether to play full songs: it does if it
// can see that this browser is logged in to Spotify, otherwise it plays
// 30-second previews. Phone browsers often hide that login from embedded
// players, so on phones we offer the Spotify app instead of "log in".
// `warn`: the player just told us it's playing a preview.
export default function SpotifyHint({ kind = 'track', id, warn = false }) {
  if (isPhone) {
    return (
      <div className={`hint spotify-phone ${warn ? 'spotify-warn' : ''}`}>
        <span>{warn ? "You're hearing a 30-second preview." : 'Phone browsers often only play previews here.'}</span>
        <a className="btn small" href={`https://open.spotify.com/${kind}/${id}`} target="_blank" rel="noopener noreferrer">Open in Spotify</a>
      </div>
    );
  }
  const login = <a href="https://accounts.spotify.com/login" target="_blank" rel="noopener noreferrer">Log in to Spotify</a>;
  if (warn) {
    return (
      <p className="hint spotify-warn">
        You're hearing a 30-second preview. {login} in this browser, then reload this page for full songs.
      </p>
    );
  }
  return (
    <p className="hint">
      Only hearing 30-second previews? {login} in this browser, then reload this page.
    </p>
  );
}
