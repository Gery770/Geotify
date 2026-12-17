import { isAndroid, isIOS, isSafari, iosBrowser } from './device.js';

// Once location is blocked, a website can't make the browser ask again. Only
// the person can undo it in settings, so show the steps for their device.
function steps() {
  if (isIOS) {
    return [
      <>Open the <b>Settings</b> app → <b>Privacy &amp; Security</b> → <b>Location Services</b>, and turn it on.</>,
      iosBrowser === 'Safari'
        ? <>In that list, tap <b>Safari Websites</b> and choose <b>While Using the App</b>.</>
        : <>In that list, tap <b>{iosBrowser}</b> and choose <b>While Using the App</b>.</>,
      ...(iosBrowser === 'Safari'
        ? [<>Back in Safari, tap the page menu button in the address bar, open this site's <b>website settings</b>, and set <b>Location</b> to <b>Allow</b>.</>]
        : []),
      <>Reload this page.</>,
    ];
  }
  if (isAndroid) {
    return [
      <>Turn on <b>Location</b> in your phone's quick settings.</>,
      <>Tap the icon left of the web address → <b>Permissions</b> → <b>Location</b> → <b>Allow</b>.</>,
      <>Reload this page.</>,
    ];
  }
  if (isSafari) {
    return [
      <>In the menu bar: <b>Safari</b> → <b>Settings</b> → <b>Websites</b> → <b>Location</b>, and set this site to <b>Allow</b>.</>,
      <>In <b>System Settings</b> → <b>Privacy &amp; Security</b> → <b>Location Services</b>, turn on <b>Safari</b>.</>,
      <>Reload this page.</>,
    ];
  }
  return [
    <>Click the icon left of the web address and set <b>Location</b> to <b>Allow</b>.</>,
    <>Check that location is turned on in your computer's privacy settings.</>,
    <>Reload this page.</>,
  ];
}

export default function LocationHelp({ onClose }) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal loc-help" role="dialog" aria-label="Turn on location" onClick={(e) => e.stopPropagation()}>
        <h2>Turn on location</h2>
        <p className="muted">Your browser is blocking location for this site, so it won't ask again by itself.</p>
        <ol>{steps().map((s, i) => <li key={i}>{s}</li>)}</ol>
        <div className="row">
          <button className="btn ghost" onClick={onClose}>Close</button>
          <button className="btn accent" onClick={() => window.location.reload()}>Reload page</button>
        </div>
      </div>
    </div>
  );
}
