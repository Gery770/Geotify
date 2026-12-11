import { useState } from 'react';

const COLORS = ['#c6f432', '#b18cff', '#3ea6ff', '#ff9f43', '#5fd39a', '#ff6b9d', '#ffd166', '#7ee0e0'];

/** Profile picture, or colored initials when there is none. */
export default function Avatar({ user, size = 36, className = '' }) {
  const [broken, setBroken] = useState(false);
  if (!user) return null;
  const style = { width: size, height: size, fontSize: Math.round(size * 0.42) };
  if (user.avatarVersion && !broken) {
    return (
      <img
        className={`avatar ${className}`}
        style={style}
        src={`/api/auth/users/${user.id}/avatar?v=${user.avatarVersion}`}
        alt=""
        onError={() => setBroken(true)}
      />
    );
  }
  const color = COLORS[(user.id || 0) % COLORS.length];
  return (
    <span className={`avatar initials ${className}`} style={{ ...style, background: color }} aria-hidden="true">
      {(user.username || '?').slice(0, 1).toUpperCase()}
    </span>
  );
}
