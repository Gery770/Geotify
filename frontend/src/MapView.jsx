import { useEffect, useRef } from 'react';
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
