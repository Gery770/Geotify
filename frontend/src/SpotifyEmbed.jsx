// Spotify player built on Spotify's iFrame API
// (https://developer.spotify.com/documentation/embeds/references/iframe-api).
// Compared with a bare <iframe>, the API lets us:
//   - switch songs in place (a takeover changes the song for everyone in the
//     zone without rebuilding the player, and keeps playing if it was),
//   - hear play/pause events, so "Listening now" can show who is playing,
//   - see the length of what's playing: a ~30 s clip means Spotify is giving
//     this browser previews only (not logged in), so we can say so.
// If Spotify's script can't load, we fall back to a plain iframe.
import { useEffect, useRef, useState } from 'react';
import SpotifyHint from './SpotifyHint.jsx';

const SCRIPT = 'https://open.spotify.com/embed/iframe-api/v1';
let apiPromise = null;

function loadIframeApi() {
  if (apiPromise) return apiPromise;
  apiPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Spotify player script timed out')), 10_000);
    window.onSpotifyIframeApiReady = (api) => {
      clearTimeout(timer);
      resolve(api);
    };
    const s = document.createElement('script');
    s.src = SCRIPT;
    s.async = true;
    s.onerror = () => {
      clearTimeout(timer);
      reject(new Error('Spotify player script failed to load'));
    };
    document.body.appendChild(s);
  }).catch((err) => {
    apiPromise = null; // let a later player try again
    throw err;
  });
  return apiPromise;
}

// Spotify's previews are 30-second clips.
const isPreviewLength = (ms) => ms > 0 && ms <= 30_500;

/**
 * kind: track | album | playlist. onPlayback({ playing }) reports play/pause.
 */
export default function SpotifyEmbed({ kind = 'track', id, height = 152, title = 'Spotify player', onPlayback }) {
  const uri = `spotify:${kind}:${id}`;
  const hostRef = useRef(null);
  const ctrlRef = useRef(null);
  const uriRef = useRef(uri);
  const playingRef = useRef(false);
  const onPlaybackRef = useRef(onPlayback);
  onPlaybackRef.current = onPlayback;
  const [failed, setFailed] = useState(false);
  const [access, setAccess] = useState(null); // null (unknown) | 'preview' | 'full'

  // Create the player once.
  useEffect(() => {
    const host = hostRef.current;
    let cancelled = false;
    loadIframeApi()
      .then((api) => {
        if (cancelled) return;
        const el = document.createElement('div');
        host.appendChild(el);
        api.createController(el, { uri: uriRef.current, width: '100%', height }, (ctrl) => {
          if (cancelled) return ctrl.destroy?.();
          ctrlRef.current = ctrl;
          ctrl.addListener('playback_update', (e) => {
            const { isPaused, duration } = e.data || {};
            const playing = !isPaused;
            if (duration > 0 && kind === 'track') setAccess(isPreviewLength(duration) ? 'preview' : 'full');
            if (playing !== playingRef.current) {
              playingRef.current = playing;
              onPlaybackRef.current?.({ playing });
            }
          });
        });
      })
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
      ctrlRef.current?.destroy?.();
      ctrlRef.current = null;
      host.innerHTML = '';
      if (playingRef.current) {
        playingRef.current = false;
        onPlaybackRef.current?.({ playing: false });
      }
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Song changed (owner picked a new one, or a request took over): swap it in place.
  useEffect(() => {
    if (uri === uriRef.current) return;
    uriRef.current = uri;
    setAccess(null);
    const ctrl = ctrlRef.current;
    if (!ctrl) return;
    const wasPlaying = playingRef.current;
    ctrl.loadUri(uri);
    if (wasPlaying) ctrl.play();
  }, [uri]);

  if (failed) {
    return (
      <>
        <iframe
          className="player"
          title={title}
          src={`https://open.spotify.com/embed/${kind}/${id}?utm_source=generator&theme=0`}
          height={height}
          allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"
          loading="lazy"
        />
        <SpotifyHint kind={kind} id={id} />
      </>
    );
  }

  return (
    <>
      <div ref={hostRef} className="player-host" style={{ minHeight: height }} title={title} />
      {access === 'preview' && <SpotifyHint kind={kind} id={id} warn />}
      {access === null && <SpotifyHint kind={kind} id={id} />}
    </>
  );
}
