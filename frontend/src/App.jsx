import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, session, locParams } from './api.js';
import MapView from './MapView.jsx';
import ZonePanel from './ZonePanel.jsx';
import AdminPanel from './AdminPanel.jsx';
import AuthModal from './AuthModal.jsx';

const TELEPORT_KEY = 'geotify.teleport';

/** Ray-casting point-in-polygon on a GeoJSON ring ([lng, lat] pairs). */
function pointInRing(lat, lng, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Approximate distance in meters from a point to a GeoJSON ring's edges. */
function distanceToRing(lat, lng, ring) {
  const kx = Math.cos((lat * Math.PI) / 180) * 111_320;
  const ky = 110_540;
  const pts = ring.map(([x, y]) => [(x - lng) * kx, (y - lat) * ky]); // point at origin
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[i + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

function loadTeleport() {
  try {
    return JSON.parse(localStorage.getItem(TELEPORT_KEY)) || { enabled: false };
  } catch {
    return { enabled: false };
  }
}

export default function App() {
  const [user, setUser] = useState(null);
  const [showAuth, setShowAuth] = useState(false);
  const [claims, setClaims] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [showAdmin, setShowAdmin] = useState(false);
  const [quota, setQuota] = useState(null);
  const [toasts, setToasts] = useState([]);
  const [flyTarget, setFlyTarget] = useState(null);

  // Location: real GPS, or "teleport" (click the map) for demos and testing.
  const [teleport, setTeleport] = useState(loadTeleport);
  const [gps, setGps] = useState(null);
  const [gpsError, setGpsError] = useState('');
  const location = teleport.enabled
    ? (teleport.lat != null ? { lat: teleport.lat, lng: teleport.lng, accuracy: 0, source: 'teleport' } : null)
    : gps;

  // Drawing a new zone.
  const [drawing, setDrawing] = useState(false);
  const [drawPoints, setDrawPoints] = useState([]);
  const [naming, setNaming] = useState(false);
  const [zoneName, setZoneName] = useState('');
  const [zoneTagline, setZoneTagline] = useState('');
  const [busy, setBusy] = useState(false);

  const toast = useCallback((text, kind = 'ok') => {
    if (!text) return;
    const id = Math.random();
    setToasts((t) => [...t, { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4200);
  }, []);

  // --- Session --------------------------------------------------------------
  useEffect(() => {
    if (session.token) api('/auth/me').then((r) => setUser(r.user)).catch(() => {});
    const onLogout = () => setUser(null);
    window.addEventListener('geotify:logout', onLogout);
    return () => window.removeEventListener('geotify:logout', onLogout);
  }, []);

  const refreshQuota = useCallback(() => {
    if (!session.token) return setQuota(null);
    api('/claims/quota').then(setQuota).catch(() => setQuota(null));
  }, []);
  useEffect(refreshQuota, [user, refreshQuota]);

  // --- Zones ----------------------------------------------------------------
  const loadClaims = useCallback(() => {
    api('/claims').then((r) => setClaims(r.claims)).catch(() => {});
  }, []);
  useEffect(() => {
    loadClaims();
    const t = setInterval(loadClaims, 15000);
    return () => clearInterval(t);
  }, [loadClaims]);

  const onChanged = useCallback(() => {
    loadClaims();
    refreshQuota();
  }, [loadClaims, refreshQuota]);

  // Open a zone from a QR code link: /?zone=123
  useEffect(() => {
    const id = Number(new URLSearchParams(window.location.search).get('zone'));
    if (!id) return;
    setSelectedId(id);
    api(`/claims/${id}`).then(({ claim }) => {
      setFlyTarget({ lat: claim.center_lat, lng: claim.center_lng, zoom: 18, key: Date.now() });
    }).catch(() => toast('That zone has expired or was removed', 'error'));
  }, [toast]);

  // --- GPS ------------------------------------------------------------------
  const firstFix = useRef(true);
  useEffect(() => {
    if (teleport.enabled) return undefined;
    if (!window.isSecureContext) {
      setGpsError('Your browser only shares location on HTTPS pages. Use Teleport mode instead.');
      return undefined;
    }
    if (!navigator.geolocation) {
      setGpsError("This browser can't share its location. Use Teleport mode instead.");
      return undefined;
    }
    const id = navigator.geolocation.watchPosition(
      (pos) => {
        setGpsError('');
        const loc = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, source: 'gps' };
        setGps(loc);
        if (firstFix.current && !new URLSearchParams(window.location.search).get('zone')) {
          firstFix.current = false;
          setFlyTarget({ ...loc, zoom: 17, key: Date.now() });
        }
      },
      (err) => setGpsError(err.code === 1
        ? 'Location permission was denied. Allow it in your browser, or use Teleport mode.'
        : "Couldn't get your location. Use Teleport mode instead."),
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [teleport.enabled]);

  function setTeleportState(next) {
    setTeleport(next);
    localStorage.setItem(TELEPORT_KEY, JSON.stringify(next));
  }

  // How far off your location might be, as the server will allow it.
  const [maxSlack, setMaxSlack] = useState(250);
  useEffect(() => {
    api('/claims/rules').then((r) => setMaxSlack(r.presenceMaxSlackM)).catch(() => {});
  }, []);
  const slack = Math.min(location?.accuracy || 0, maxSlack);

  // Which zones am I in? Inside the shape, or close enough that your accuracy
  // circle reaches it. (The server checks this again for every action.)
  const hereIds = useMemo(() => {
    const ids = new Set();
    if (location) {
      for (const c of claims) {
        const ring = c.area.coordinates[0];
        if (pointInRing(location.lat, location.lng, ring) || (slack > 0 && distanceToRing(location.lat, location.lng, ring) <= slack)) {
          ids.add(c.id);
        }
      }
    }
    return ids;
  }, [claims, location?.lat, location?.lng, slack]); // eslint-disable-line react-hooks/exhaustive-deps

  // Walking into a zone opens it.
  const prevHere = useRef(new Set());
  useEffect(() => {
    const entered = [...hereIds].find((id) => !prevHere.current.has(id));
    prevHere.current = hereIds;
    if (entered && !drawing) {
      setSelectedId(entered);
      setShowAdmin(false);
    }
  }, [hereIds, drawing]);

  // --- Map clicks -----------------------------------------------------------
  function onMapClick(pt) {
    if (drawing && !naming) {
      setDrawPoints((p) => [...p, pt]);
    } else if (teleport.enabled && !drawing) {
      setTeleportState({ enabled: true, ...pt });
    }
  }

  function startDrawing() {
    if (!user) return setShowAuth(true);
    if (!location) return toast('We need your location first. Allow location access, or turn on Teleport.', 'error');
    if (quota && quota.remaining <= 0) return toast(`You've used all ${quota.limit} claims for today`, 'error');
    setSelectedId(null);
    setShowAdmin(false);
    setDrawing(true);
    setDrawPoints([]);
    setNaming(false);
    setZoneName('');
    setZoneTagline('');
    setFlyTarget({ ...location, zoom: 18, key: Date.now() });
  }

  function cancelDrawing() {
    setDrawing(false);
    setDrawPoints([]);
    setNaming(false);
  }

  async function submitZone(e) {
    e.preventDefault();
    setBusy(true);
    try {
      const { claim } = await api('/claims', {
        method: 'POST',
        body: { name: zoneName, tagline: zoneTagline, points: drawPoints.map((p) => [p.lat, p.lng]), ...locParams(location) },
      });
      toast(`"${claim.name}" is yours for 48 hours. Pick a song!`);
      cancelDrawing();
      onChanged();
      setSelectedId(claim.id);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusy(false);
    }
  }

  function logout() {
    session.token = null;
    setUser(null);
    setShowAdmin(false);
  }

  const hereZone = claims.find((c) => hereIds.has(c.id));

  return (
    <div className="app">
      <MapView
        claims={claims}
        selectedId={selectedId}
        onSelect={(id) => { setSelectedId(id); setShowAdmin(false); }}
        user={user}
        location={location}
        hereIds={hereIds}
        drawing={drawing}
        drawPoints={drawPoints}
        onMapClick={onMapClick}
        flyTarget={flyTarget}
      />

      <header className="topbar">
        <div className="brand"><img className="logo" src="/logo.svg" alt="" /> Geotify</div>
        <div className="top-actions">
          <button
            className={`chip ${teleport.enabled ? 'teleport-on' : ''}`}
            title="Teleport mode: click the map to set where you are (for demos)"
            onClick={() => {
              const next = { ...teleport, enabled: !teleport.enabled };
              if (next.enabled && next.lat == null && gps) Object.assign(next, { lat: gps.lat, lng: gps.lng });
              setTeleportState(next);
              toast(next.enabled ? 'Teleport on: click the map to move yourself' : 'Teleport off: using your real location');
            }}
          >
            {teleport.enabled ? '✦ Teleport ON' : '✦ Teleport'}
          </button>
          {location && (
            <button className="chip" title="Center on me" onClick={() => setFlyTarget({ ...location, zoom: 17, key: Date.now() })}>◎</button>
          )}
          {user && quota && (
            <span className="chip quota" title="Claims reset at midnight UTC">{quota.remaining}/{quota.limit} claims</span>
          )}
          {user?.role === 'admin' && (
            <button className={`chip ${showAdmin ? 'on' : ''}`} onClick={() => { setShowAdmin(!showAdmin); setSelectedId(null); }}>Admin</button>
          )}
          {user ? (
            <button className="chip" onClick={logout} title="Log out">{user.username} ⎋</button>
          ) : (
            <button className="chip accent" onClick={() => setShowAuth(true)}>Log in</button>
          )}
        </div>
      </header>

      {gpsError && !teleport.enabled && <div className="banner">{gpsError}</div>}
      {teleport.enabled && !location && <div className="banner">Teleport is on. Click the map to place yourself.</div>}

      {!drawing && !selectedId && !showAdmin && (
        <div className="here-card">
          {hereZone ? (
            <button className="here-btn" onClick={() => setSelectedId(hereZone.id)}>
              You're in <strong>{hereZone.name}</strong>
              {hereZone.current_track_name && <> · ♪ {hereZone.current_track_name}</>}
            </button>
          ) : (
            <span className="muted">{location ? "You're not in a zone. Claim this spot!" : 'Finding you…'}</span>
          )}
          {location?.source === 'gps' && location.accuracy > 50 && (
            <span className="accuracy" title="Laptops find you by Wi-Fi, which is rough. Phones with GPS are much more precise. Zones your blue circle touches count as here.">
              ±{Math.round(location.accuracy)} m
            </span>
          )}
          <button className="btn accent" onClick={startDrawing}>+ Claim a zone</button>
        </div>
      )}

      {drawing && (
        <div className="draw-bar">
          {!naming ? (
            <>
              <p>
                <strong>Tap the map to place corners</strong> around your spot. You must be inside it (or within your blue accuracy circle).
                <span className="muted"> {drawPoints.length} corner{drawPoints.length === 1 ? '' : 's'}</span>
              </p>
              <div className="row">
                <button className="btn ghost" onClick={cancelDrawing}>Cancel</button>
                <button className="btn" disabled={!drawPoints.length} onClick={() => setDrawPoints((p) => p.slice(0, -1))}>Undo</button>
                <button className="btn accent" disabled={drawPoints.length < 3} onClick={() => setNaming(true)}>Done</button>
              </div>
            </>
          ) : (
            <form onSubmit={submitZone}>
              <input autoFocus required maxLength={60} placeholder="Zone name, e.g. Bean There Café" value={zoneName} onChange={(e) => setZoneName(e.target.value)} />
              <input maxLength={140} placeholder="Tagline (optional), e.g. SONG OF THE DAY ☕" value={zoneTagline} onChange={(e) => setZoneTagline(e.target.value)} />
              <div className="row">
                <button type="button" className="btn ghost" onClick={() => setNaming(false)}>Back</button>
                <button className="btn accent" disabled={busy || !zoneName.trim()}>
                  Claim it{quota ? ` (uses 1 of ${quota.remaining})` : ''}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {selectedId && !drawing && (
        <ZonePanel
          claimId={selectedId}
          user={user}
          location={location}
          quota={quota}
          onClose={() => setSelectedId(null)}
          onChanged={onChanged}
          toast={toast}
          requireLogin={() => setShowAuth(true)}
        />
      )}

      {showAdmin && user?.role === 'admin' && (
        <AdminPanel
          toast={toast}
          onClose={() => setShowAdmin(false)}
          onChanged={onChanged}
          onShowZone={(z) => {
            setShowAdmin(false);
            setSelectedId(z.id);
            setFlyTarget({ lat: z.lat, lng: z.lng, zoom: 18, key: Date.now() });
          }}
        />
      )}

      {showAuth && (
        <AuthModal
          onClose={() => setShowAuth(false)}
          onDone={(u) => {
            setUser(u);
            setShowAuth(false);
            toast(`Hi ${u.username}!`);
          }}
        />
      )}

      <div className="toasts">
        {toasts.map((t) => <div key={t.id} className={`toast ${t.kind}`}>{t.text}</div>)}
      </div>
    </div>
  );
}
