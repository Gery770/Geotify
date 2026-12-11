// Spotify's player decides by itself whether to play full songs: it does if
// this browser is logged in to Spotify, otherwise it plays 30-second previews.
// The player is on Spotify's site, so we can't see whether you're logged in;
// we can only point you at the login page.
export default function SpotifyHint() {
  return (
    <p className="hint">
      Only hearing 30-second previews?{' '}
      <a href="https://accounts.spotify.com/login" target="_blank" rel="noopener noreferrer">Log in to Spotify</a>
      {' '}in this browser, then reload this page.
    </p>
  );
}
