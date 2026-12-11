// Spotify's player decides by itself whether to play full songs: it does if
// this browser is logged in to Spotify, otherwise it plays 30-second previews.
// `warn`: the player just told us it's playing a preview.
export default function SpotifyHint({ warn = false }) {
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
