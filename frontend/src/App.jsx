import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, session, locParams } from './api.js';
import MapView from './MapView.jsx';
import ZonePanel from './ZonePanel.jsx';
import AdminPanel from './AdminPanel.jsx';
import AuthModal from './AuthModal.jsx';
import ProfileModal from './ProfileModal.jsx';
import Avatar from './Avatar.jsx';
import LocationHelp from './LocationHelp.jsx';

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

/** Approximate area in m² of a polygon given as [{lat, lng}, ...]. */
function polygonAreaM2(points) {
  if (points.length < 3) return 0;
  const lat0 = points[0].lat;
  const kx = Math.cos((lat0 * Math.PI) / 180) * 111_320;
  const ky = 110_540;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += (a.lng * kx) * (b.lat * ky) - (b.lng * kx) * (a.lat * ky);
  }
  return Math.abs(sum) / 2;
}

/**
 * True if the outline (closed back to the first point) crosses itself, like a
 * bow tie. A zone must be one simple shape with a single inside.
 */
function selfIntersects(points) {
  const n = points.length;
  if (n < 4) return false;
  const P = points.map((p) => [p.lng, p.lat]);
  const orient = (a, b, c) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
  const onSeg = (a, b, c) => Math.min(a[0], b[0]) <= c[0] && c[0] <= Math.max(a[0], b[0])
    && Math.min(a[1], b[1]) <= c[1] && c[1] <= Math.max(a[1], b[1]);
  const cross = (a, b, c, d) => {
    const o1 = orient(a, b, c); const o2 = orient(a, b, d);
    const o3 = orient(c, d, a); const o4 = orient(c, d, b);
    if (o1 !== o2 && o3 !== o4) return true;
    return (o1 === 0 && onSeg(a, b, c)) || (o2 === 0 && onSeg(a, b, d))
      || (o3 === 0 && onSeg(c, d, a)) || (o4 === 0 && onSeg(c, d, b));
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      // Skip edges that share a corner.
      if (j === i + 1 || (i === 0 && j === n - 1)) continue;
      if (cross(P[i], P[(i + 1) % n], P[j], P[(j + 1) % n])) return true;
    }
  }
  return false;
}

/**
 * On http://<ip>:30080 or http://ec2-a-b-c-d.<region>.compute.amazonaws.com:30080
 * the browser won't share location. The same server also answers on
 * https://a-b-c-d.sslip.io (see scripts/ec2-expose.sh), so link there.
 */
function secureUrl() {
  if (window.isSecureContext) return null;
  const h = window.location.hostname;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/) || h.match(/^ec2-(\d+)-(\d+)-(\d+)-(\d+)\./);
  return m ? `https://${m.slice(1, 5).join('-')}.sslip.io${window.location.pathname}${window.location.search}` : null;
}

const fmtM2 = (n) => `${Math.round(n).toLocaleString('en-US')} m²`;

function loadTeleport() {
  try {
    const t = JSON.parse(localStorage.getItem(TELEPORT_KEY));
    return t && Number.isFinite(t.lat) && Number.isFinite(t.lng) && t.enabled !== false ? { lat: t.lat, lng: t.lng } : null;
  } catch {
    return null;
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
  const [profileId, setProfileId] = useState(null); // whose profile is open
  const [playing, setPlaying] = useState(false); // is a zone's Spotify player playing?

  // Location: real GPS, unless an admin has teleported (clicked a spot on the
  // map to stand there, for demos). "Reset location" goes back to GPS.
  const isAdmin = user?.role === 'admin';
  const [teleportPt, setTeleportPt] = useState(loadTeleport);
  const [picking, setPicking] = useState(false); // waiting for the admin to click a spot
  const [gps, setGps] = useState(null);
  const [gpsError, setGpsError] = useState('');
  const [gpsDenied, setGpsDenied] = useState(false);
  const [gpsTry, setGpsTry] = useState(0); // bump to ask for location again
  const [showLocHelp, setShowLocHelp] = useState(false);
  const teleported = isAdmin && Boolean(teleportPt);
  const location = teleported ? { ...teleportPt, accuracy: 0, source: 'teleport' } : gps;
  const teleportedRef = useRef(teleported);
  teleportedRef.current = teleported;

  // Drawing a new zone.
  const [drawing, setDrawing] = useState(false);
  const [drawPoints, setDrawPoints] = useState([]);
  const [naming, setNaming] = useState(false);
  const [zoneName, setZoneName] = useState('');
  const [zoneTagline, setZoneTagline] = useState('');
  const [zonePermanent, setZonePermanent] = useState(false); // admins only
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
  // GPS keeps running while teleported, so "Reset location" is instant.
  useEffect(() => {
    if (!window.isSecureContext) {
      setGpsError('Your browser only shares location on HTTPS pages.');
      return undefined;
    }
    if (!navigator.geolocation) {
      setGpsError("This browser can't share its location.");
      return undefined;
    }
    const id = navigator.geolocation.watchPosition(
      (pos) => {
        setGpsError('');
        setGpsDenied(false);
        setShowLocHelp(false);
        const loc = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, source: 'gps' };
        setGps(loc);
        if (firstFix.current && !teleportedRef.current && !new URLSearchParams(window.location.search).get('zone')) {
          firstFix.current = false;
          setFlyTarget({ ...loc, zoom: 17, key: Date.now() });
        }
      },
      (err) => {
        const denied = err.code === 1;
        setGpsDenied(denied);
        setGpsError(denied ? 'Location is blocked for this site.' : "Couldn't get your location.");
        // They pressed the button and the browser refused without asking.
        if (denied && gpsTry > 0) setShowLocHelp(true);
      },
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [gpsTry]);

  const askLocation = () => {
    setGpsError('');
    setGpsTry((n) => n + 1);
  };

  // After a reload while teleported, start the map at the teleported spot.
  useEffect(() => {
    if (teleported && firstFix.current && !new URLSearchParams(window.location.search).get('zone')) {
      firstFix.current = false;
      setFlyTarget({ ...teleportPt, zoom: 17, key: Date.now() });
    }
  }, [teleported]); // eslint-disable-line react-hooks/exhaustive-deps

  function teleportTo(pt) {
    setTeleportPt(pt);
    if (pt) localStorage.setItem(TELEPORT_KEY, JSON.stringify(pt));
    else localStorage.removeItem(TELEPORT_KEY);
  }

  function resetLocation() {
    teleportTo(null);
    setPicking(false);
    if (gps) setFlyTarget({ ...gps, zoom: 17, key: Date.now() });
    toast(gps ? 'Back to your real location' : 'Back to your real location (waiting for GPS)');
  }

  // Esc cancels picking a teleport spot.
  useEffect(() => {
    if (!picking) return undefined;
    const onKey = (e) => e.key === 'Escape' && setPicking(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [picking]);

  // How far off your location might be, as the server will allow it.
  const [maxSlack, setMaxSlack] = useState(250);
  const [maxArea, setMaxArea] = useState(20000);
  useEffect(() => {
    api('/claims/rules').then((r) => {
      setMaxSlack(r.presenceMaxSlackM);
      setMaxArea(r.maxClaimAreaM2);
    }).catch(() => {});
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
    if (picking) {
      teleportTo(pt);
      setPicking(false);
      toast('Teleported. This is your location until you reset it.');
    } else if (drawing && !naming) {
      setDrawPoints((p) => [...p, pt]);
    }
  }

  function startDrawing() {
    if (!user) return setShowAuth(true);
    if (!location) return toast('We need your location first. Allow location access in your browser.', 'error');
    setPicking(false);
    if (quota && !quota.unlimited && quota.remaining <= 0) return toast(`You've used all ${quota.limit} claims for today`, 'error');
    setSelectedId(null);
    setShowAdmin(false);
    setDrawing(true);
    setDrawPoints([]);
    setNaming(false);
    setZoneName('');
    setZoneTagline('');
    setZonePermanent(false);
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
        body: { name: zoneName, tagline: zoneTagline, permanent: isAdmin && zonePermanent, points: drawPoints.map((p) => [p.lat, p.lng]), ...locParams(location) },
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
    setPicking(false);
    teleportTo(null);
  }

  // Heartbeat: tell the server where we are so zones can show "Listening now".
  // Every 20 s, and right away when we walk into or out of a zone.
  const locRef = useRef(location);
  locRef.current = location;
  const hereKey = [...hereIds].sort().join(',');
  useEffect(() => {
    if (!user) return undefined;
    const beat = () => {
      if (locRef.current) api('/music/presence', { method: 'POST', body: { ...locParams(locRef.current), playing } }).catch(() => {});
    };
    beat();
    const t = setInterval(beat, 20000);
    return () => clearInterval(t);
  }, [user?.id, hereKey, playing]); // eslint-disable-line react-hooks/exhaustive-deps

  const hereZone = claims.find((c) => hereIds.has(c.id));
  const drawArea = useMemo(() => polygonAreaM2(drawPoints), [drawPoints]);
  const drawCrosses = useMemo(() => selfIntersects(drawPoints), [drawPoints]);
  const drawTooBig = drawArea > maxArea;

  return (
    <div className="app">
      <MapView
        claims={claims}
        selectedId={selectedId}
        onSelect={(id) => { setSelectedId(id); setShowAdmin(false); }}
        user={user}
        location={location}
        hereIds={hereIds}
        drawing={drawing || picking}
        drawPoints={drawPoints}
        drawInvalid={drawing && (drawTooBig || drawCrosses)}
        onMapClick={onMapClick}
        onMovePoint={(i, pt) => setDrawPoints((ps) => ps.map((p, k) => (k === i ? pt : p)))}
        onRemovePoint={(i) => setDrawPoints((ps) => ps.filter((_, k) => k !== i))}
        flyTarget={flyTarget}
      />

      <header className="topbar">
        <div className="brand"><img className="logo" src="/logo.svg" alt="" /> Geotify</div>
        <div className="top-actions">
          {isAdmin && (
            <button
              className={`chip ${picking ? 'teleport-on' : ''}`}
              title="Admin: click this, then click anywhere on the map to stand there"
              onClick={() => {
                if (picking) return setPicking(false);
                cancelDrawing();
                setPicking(true);
              }}
            >
              {picking ? '✦ Pick a spot… (Esc)' : '✦ Teleport'}
            </button>
          )}
          {teleported && (
            <button className="chip" title="Go back to using your device's real location" onClick={resetLocation}>
              ⟲ Reset location
            </button>
          )}
          {location && (
            <button className="chip" title="Center on me" onClick={() => setFlyTarget({ ...location, zoom: 17, key: Date.now() })}>◎</button>
          )}
          {user && quota && (
            <span className="chip quota" title={quota.unlimited ? 'Admins have no daily limit' : 'Claims reset at midnight UTC'}>{quota.unlimited ? '∞ claims' : `${quota.remaining}/${quota.limit} claims`}</span>
          )}
          {user?.role === 'admin' && (
            <button className={`chip ${showAdmin ? 'on' : ''}`} onClick={() => { setShowAdmin(!showAdmin); setSelectedId(null); }}>Admin</button>
          )}
          {user ? (
            <button className="chip user-chip" onClick={() => setProfileId(user.id)} title="Your profile">
              <Avatar user={user} size={24} /> {user.username}
            </button>
          ) : (
            <button className="chip accent" onClick={() => setShowAuth(true)}>Log in</button>
          )}
        </div>
      </header>

      {picking ? (
        <div className="banner pick">Click anywhere on the map to teleport there. Press Esc to cancel.</div>
      ) : (
        gpsError && !teleported && (
          <div className="banner">
            {gpsError}
            {secureUrl() && <> <a href={secureUrl()}>Open the secure (HTTPS) version</a></>}
            {gpsDenied && <> <button className="link" onClick={() => setShowLocHelp(true)}>How to turn it on</button></>}
          </div>
        )
      )}

      {!drawing && !selectedId && !showAdmin && (
        <div className="here-card">
          {hereZone ? (
            <button className="here-btn" onClick={() => setSelectedId(hereZone.id)}>
              You're in <strong>{hereZone.name}</strong>
              {hereZone.current_track_name && <> · ♪ {hereZone.current_track_name}</>}
            </button>
          ) : (
            <span className="muted">{location ? "You're not in a zone. Claim this spot!" : gpsError ? "We can't see where you are." : 'Finding you…'}</span>
          )}
          {location?.source === 'gps' && location.accuracy > 50 && (
            <span className="accuracy" title="Laptops find you by Wi-Fi, which is rough. Phones with GPS are much more precise. Zones your blue circle touches count as here.">
              ±{Math.round(location.accuracy)} m
            </span>
          )}
          {!location && window.isSecureContext && navigator.geolocation && (
            <button className="btn" onClick={askLocation}>Share my location</button>
          )}
          <button className="btn accent" onClick={startDrawing}>+ Claim a zone</button>
        </div>
      )}

      {drawing && (
        <div className="draw-bar">
          {!naming ? (
            <>
              <p>
                <strong>Click to add corners</strong> around your spot. Drag a corner to move it, right-click (or long-press) to remove it. You must be inside the zone.
                <span className="muted"> {drawPoints.length} corner{drawPoints.length === 1 ? '' : 's'}</span>
              </p>
              {drawCrosses && (
                <p className="draw-warning">The edges cross. A zone has to be one solid shape, so drag a corner to untangle it.</p>
              )}
              {drawPoints.length >= 3 && (
                <div className={`area-meter ${drawTooBig ? 'over' : ''}`}>
                  <div className="area-text">
                    <span>Size: <strong>{fmtM2(drawArea)}</strong></span>
                    <span className="muted">
                      {drawArea > maxArea ? `Too big. Max ${fmtM2(maxArea)}` : `max ${fmtM2(maxArea)}`}
                    </span>
                  </div>
                  <div className="area-track"><div className="area-fill" style={{ width: `${Math.min(100, (drawArea / maxArea) * 100)}%` }} /></div>
                </div>
              )}
              <div className="row">
                <button className="btn ghost" onClick={cancelDrawing}>Cancel</button>
                <button className="btn" disabled={!drawPoints.length} onClick={() => setDrawPoints((p) => p.slice(0, -1))}>Undo</button>
                <button className="btn accent" disabled={drawPoints.length < 3 || drawTooBig || drawCrosses} onClick={() => setNaming(true)}>Done</button>
              </div>
            </>
          ) : (
            <form onSubmit={submitZone}>
              <input autoFocus required maxLength={60} placeholder="Zone name, e.g. Bean There Café" value={zoneName} onChange={(e) => setZoneName(e.target.value)} />
              <input maxLength={140} placeholder="Tagline (optional), e.g. SONG OF THE DAY ☕" value={zoneTagline} onChange={(e) => setZoneTagline(e.target.value)} />
              {isAdmin && (
                <label className="check">
                  <input type="checkbox" checked={zonePermanent} onChange={(e) => setZonePermanent(e.target.checked)} />
                  ∞ Permanent zone (admin): never expires
                </label>
              )}
              <div className="row">
                <button type="button" className="btn ghost" onClick={() => setNaming(false)}>Back</button>
                <button className="btn accent" disabled={busy || !zoneName.trim()}>
                  Claim it{quota && !quota.unlimited ? ` (uses 1 of ${quota.remaining})` : ''}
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
          onOpenProfile={setProfileId}
          onPlayback={({ playing: p }) => setPlaying(p)}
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

      {profileId && (
        <ProfileModal
          userId={profileId}
          me={user}
          toast={toast}
          onClose={() => setProfileId(null)}
          onUserUpdated={(patch) => setUser((u) => ({ ...u, ...patch }))}
          onLogout={() => { setProfileId(null); logout(); }}
          onShowZone={(z) => {
            setProfileId(null);
            setShowAdmin(false);
            setSelectedId(z.id);
            setFlyTarget({ lat: z.lat, lng: z.lng, zoom: 18, key: Date.now() });
          }}
        />
      )}

      {showLocHelp && <LocationHelp onClose={() => setShowLocHelp(false)} />}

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
