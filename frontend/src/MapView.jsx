import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import {
  MapContainer, TileLayer, Polygon, Polyline, CircleMarker, Circle, Marker, Tooltip, useMap, useMapEvents,
} from 'react-leaflet';

// GeoJSON is [lng, lat]; Leaflet wants [lat, lng].
const toLatLngs = (area) => area.coordinates[0].map(([lng, lat]) => [lat, lng]);

function ClickHandler({ onClick, drawing }) {
  useMapEvents({
    click: (e) => onClick({ lat: e.latlng.lat, lng: e.latlng.lng }),
    // While drawing, right-clicking the map shouldn't open the browser menu.
    contextmenu: (e) => drawing && L.DomEvent.preventDefault(e.originalEvent),
  });
  return null;
}

// Made once: swapping a marker's icon mid-drag would cancel the drag.
const CORNER_ICONS = [false, true].map((first) => L.divIcon({
  className: `corner-handle${first ? ' first' : ''}`,
  iconSize: [16, 16],
  iconAnchor: [8, 8],
}));

/** A draggable corner of the zone being drawn. Right-click / long-press removes it. */
function Corner({ point, index, onMove, onRemove }) {
  return (
    <Marker
      position={[point.lat, point.lng]}
      icon={CORNER_ICONS[index === 0 ? 1 : 0]}
      draggable
      autoPan
      eventHandlers={{
        drag: (e) => {
          const { lat, lng } = e.target.getLatLng();
          onMove(index, { lat, lng });
        },
        contextmenu: (e) => {
          L.DomEvent.stop(e.originalEvent);
          onRemove(index);
        },
        click: (e) => L.DomEvent.stop(e.originalEvent),
      }}
    >
      <Tooltip direction="top" offset={[0, -8]}>Drag to move · right-click to remove</Tooltip>
    </Marker>
  );
}

/** Moves the map when `target` changes ({lat, lng, zoom, key}). */
function FlyTo({ target }) {
  const map = useMap();
  useEffect(() => {
    if (target) map.flyTo([target.lat, target.lng], target.zoom ?? Math.max(map.getZoom(), 17), { duration: 0.8 });
  }, [target?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

// --- Song pins -------------------------------------------------------------
// Zones are small (a city block at most), so from far away they're invisible.
// Below PIN_MAX_ZOOM every zone also gets a pin showing its current song's
// album art; clicking it flies to the zone and opens it.
const PIN_MAX_ZOOM = 16;
const pinIcons = new Map();

const groupIcons = new Map();

/** A pin for several overlapping zones: the top zone's art plus a count. */
function groupIcon(lead, count, userId) {
  const key = `g|${lead.id}|${count}|${lead.current_track_image || ''}|${lead.owner_id === userId}`;
  if (groupIcons.has(key)) return groupIcons.get(key);
  const base = pinIcon(lead, userId, true).options.html.cloneNode(true);
  base.classList.add('group');
  base.appendChild(Object.assign(document.createElement('span'), { className: 'ping-count', textContent: String(count) }));
  const icon = L.divIcon({ html: base, className: 'ping-icon', iconSize: [46, 58], iconAnchor: [23, 58], tooltipAnchor: [0, -54] });
  groupIcons.set(key, icon);
  return icon;
}

/**
 * Greedy grouping in screen pixels: zones whose pins would overlap at this
 * zoom share one pin. Zones with a song lead their group.
 */
function groupPins(map, claims, radiusPx = 54) {
  const ranked = [...claims].sort((a, b) => Number(Boolean(b.current_track_id)) - Number(Boolean(a.current_track_id)) || a.id - b.id);
  const groups = [];
  for (const c of ranked) {
    const pt = map.latLngToLayerPoint([c.center_lat, c.center_lng]);
    const g = groups.find((x) => x.pt.distanceTo(pt) < radiusPx);
    if (g) g.members.push(c);
    else groups.push({ pt, members: [c] });
  }
  return groups;
}

function pinIcon(claim, userId, template = false) {
  const kind = claim.owner_id === userId ? 'mine' : claim.current_track_id ? 'song' : 'empty';
  const art = claim.current_track_image || '';
  const key = `${template ? 't' : claim.id}|${kind}|${art}`; // one element per pin: Leaflet inserts this exact node
  if (pinIcons.has(key)) return pinIcons.get(key);
  // Build the element with the DOM (not an HTML string), so URLs can't inject markup.
  const el = document.createElement('div');
  el.className = `ping ${kind}`;
  if (claim.current_track_id) el.appendChild(Object.assign(document.createElement('span'), { className: 'ping-pulse' }));
  const bubble = Object.assign(document.createElement('div'), { className: 'ping-bubble' });
  if (art) bubble.appendChild(Object.assign(document.createElement('img'), { src: art, alt: '' }));
  else bubble.appendChild(Object.assign(document.createElement('span'), { className: 'ping-note', textContent: '♪' }));
  el.appendChild(bubble);
  el.appendChild(Object.assign(document.createElement('span'), { className: 'ping-tip' }));
  const icon = L.divIcon({ html: el, className: 'ping-icon', iconSize: [46, 58], iconAnchor: [23, 58], tooltipAnchor: [0, -54] });
  pinIcons.set(key, icon);
  return icon;
}

function SongPins({ claims, userId, onOpen }) {
  const map = useMap();
  const [zoom, setZoom] = useState(map.getZoom());
  useMapEvents({ zoomend: () => setZoom(map.getZoom()) });
  if (zoom >= PIN_MAX_ZOOM) return null;
  return groupPins(map, claims).map(({ members }) => {
    if (members.length === 1) return <ZonePin key={`pin-${members[0].id}`} claim={members[0]} userId={userId} onOpen={onOpen} />;
    const lead = members[0];
    const bounds = L.latLngBounds(members.map((m) => [m.center_lat, m.center_lng]));
    return (
      <Marker
        key={`group-${members.map((m) => m.id).join('-')}`}
        position={bounds.getCenter()}
        icon={groupIcon(lead, members.length, userId)}
        riseOnHover
        eventHandlers={{
          // Zoom in far enough to pull the group apart.
          click: () => map.flyToBounds(bounds.pad(0.5), { maxZoom: Math.min(map.getZoom() + 4, PIN_MAX_ZOOM - 1), duration: 1 }),
        }}
      >
        <Tooltip direction="top">
          <strong>{members.length} zones</strong>
          <br />
          {members.slice(0, 4).map((m) => m.name).join(', ')}{members.length > 4 ? '…' : ''}
        </Tooltip>
      </Marker>
    );
  });
}

function ZonePin({ claim: c, userId, onOpen }) {
  const map = useMap();
  return (
    <Marker
      key={`pin-${c.id}`}
      position={[c.center_lat, c.center_lng]}
      icon={pinIcon(c, userId)}
      riseOnHover
      eventHandlers={{
        click: () => {
          // Fit the zone, leaving room for the zone panel at the bottom on phones.
          const narrow = window.innerWidth < 760;
          map.flyToBounds(L.latLngBounds(toLatLngs(c.area)), {
            paddingTopLeft: [40, 90],
            paddingBottomRight: narrow ? [40, Math.round(window.innerHeight * 0.5)] : [440, 40],
            maxZoom: 18,
            duration: 1.2,
          });
          onOpen(c.id);
        },
      }}
    >
      <Tooltip direction="top">
        <strong>{c.name}</strong>
        <br />
        {c.current_track_id ? `♪ ${c.current_track_name}${c.current_track_artist ? ` · ${c.current_track_artist}` : ''}` : 'No song yet'}
      </Tooltip>
    </Marker>
  );
}

function styleFor(claim, { selectedId, userId, hereIds }) {
  const mine = claim.owner_id === userId;
  const here = hereIds.has(claim.id);
  const selected = claim.id === selectedId;
  const color = mine ? '#c6f432' : claim.current_track_id ? '#b18cff' : '#7d8a99';
  return {
    color,
    weight: selected ? 4 : here ? 3 : 2,
    fillColor: color,
    fillOpacity: selected ? 0.35 : here ? 0.28 : 0.16,
    dashArray: claim.current_track_id ? null : '6 6',
  };
}

export default function MapView({
  claims, selectedId, onSelect, user, location, hereIds, drawing, drawPoints, drawInvalid, onMapClick, flyTarget,
  onMovePoint, onRemovePoint,
}) {
  const initial = useRef(location ? [location.lat, location.lng] : [39.5, -98.35]);
  return (
    <MapContainer
      center={initial.current}
      zoom={location ? 17 : 4}
      className={`map ${drawing ? 'drawing' : ''}`}
      zoomControl={false}
      worldCopyJump
    >
      <TileLayer
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        maxZoom={19}
      />
      <ClickHandler onClick={onMapClick} drawing={drawing} />
      <FlyTo target={flyTarget} />

      {claims.map((c) => (
        <Polygon
          key={c.id}
          positions={toLatLngs(c.area)}
          pathOptions={styleFor(c, { selectedId, userId: user?.id, hereIds })}
          eventHandlers={{
            click: (e) => {
              L.DomEvent.stopPropagation(e);
              // While drawing, a click on a zone still places a corner (or teleports).
              if (drawing) onMapClick({ lat: e.latlng.lat, lng: e.latlng.lng });
              else onSelect(c.id);
            },
          }}
        >
          <Tooltip direction="top" sticky>
            <strong>{c.name}</strong>
            <br />
            {c.current_track_id ? `♪ ${c.current_track_name}${c.current_track_artist ? ` · ${c.current_track_artist}` : ''}` : 'No song yet'}
          </Tooltip>
        </Polygon>
      ))}

      {!drawing && <SongPins claims={claims} userId={user?.id} onOpen={onSelect} />}

      {drawing && drawPoints.length > 0 && (
        <>
          {drawPoints.length < 3 ? (
            <Polyline positions={drawPoints.map((p) => [p.lat, p.lng])} pathOptions={{ color: '#c6f432', weight: 3, dashArray: '4 6' }} interactive={false} />
          ) : (
            // Shown closed, so you see exactly the shape that will be claimed.
            <Polygon
              positions={drawPoints.map((p) => [p.lat, p.lng])}
              pathOptions={{ color: drawInvalid ? '#ff6b6b' : '#c6f432', fillColor: drawInvalid ? '#ff6b6b' : '#c6f432', weight: 3, dashArray: '4 6', fillOpacity: 0.2 }}
              interactive={false}
            />
          )}
          {drawPoints.map((p, i) => (
            <Corner key={i} point={p} index={i} onMove={onMovePoint} onRemove={onRemovePoint} />
          ))}
        </>
      )}

      {location && (
        <>
          {location.source === 'teleport' && (
            // Teleported spots are exact, but a ring makes "you are here" easy to spot.
            <Circle center={[location.lat, location.lng]} radius={20} pathOptions={{ color: '#ff9f43', weight: 2, dashArray: '5 5', fillColor: '#ff9f43', fillOpacity: 0.1 }} interactive={false} />
          )}
          {location.accuracy > 0 && location.accuracy < 500 && (
            <Circle center={[location.lat, location.lng]} radius={location.accuracy} pathOptions={{ color: '#3ea6ff', weight: 1, fillOpacity: 0.08 }} interactive={false} />
          )}
          <CircleMarker
            center={[location.lat, location.lng]}
            radius={8}
            pathOptions={{ color: '#fff', weight: 3, fillColor: location.source === 'teleport' ? '#ff9f43' : '#3ea6ff', fillOpacity: 1 }}
            interactive={false}
          />
        </>
      )}
    </MapContainer>
  );
}
