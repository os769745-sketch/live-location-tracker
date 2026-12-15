const $ = (selector) => document.querySelector(selector);
const views = ['create-view', 'owner-view', 'recipient-view'];
const state = { id: null, token: null, role: null, session: null, map: null, marker: null, markerPosition: null, markerAnimation: null, info: null, socket: null, watchId: null, config: null, lastLocationSentAt: 0 };
const api = async (path, body, method = body ? 'POST' : 'GET') => {
  const response = await fetch(path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store'
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || `Request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return response.status === 204 ? null : response.json();
};
function showView(id) { views.forEach((view) => $(`#${view}`).classList.toggle('hidden', view !== id)); }
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2600);
}
function setStatus(status) {
  const labels = { pending: 'Pending', active: 'Sharing', paused: 'Paused', denied: 'Denied', stopped: 'Stopped', expired: 'Expired' };
  if (state.role === 'owner') {
    const chip = $('#owner-status');
    chip.className = `status-chip ${status}`;
    chip.innerHTML = `<i></i> ${labels[status] || status}`;
    $('#map-status').textContent = status === 'active' ? 'Live location' : labels[status] || status;
    $('#map-empty').classList.toggle('hidden', status === 'active' && Boolean(state.session?.location));
    const controls = $('#owner-controls');
    controls.replaceChildren();
    const addButton = (text, action, className = 'button button-secondary') => {
      const button = document.createElement('button');
      button.className = className;
      button.textContent = text;
      button.onclick = () => control(action, 'owner');
      controls.append(button);
    };
    if (status === 'active') { addButton('Pause sharing', 'pause'); addButton('Stop', 'stop', 'button button-stop'); }
    if (status === 'paused') { addButton('Resume sharing', 'resume'); addButton('Stop', 'stop', 'button button-stop'); }
    if (status === 'pending') addButton('Cancel request', 'stop', 'button button-stop');
    if (state.marker?.content) state.marker.content.classList.toggle('paused-pin', status === 'paused');
  }
  if (state.role === 'recipient') {
    const chipR = $('#recipient-status');
    chipR.className = `status-chip ${status}`;
    chipR.innerHTML = `<i></i> ${labels[status] || status}`;
    $('#recipient-controls').classList.toggle('hidden', !['active', 'paused'].includes(status));
    $('#allow-button').classList.toggle('hidden', status !== 'pending');
    $('#deny-button').classList.toggle('hidden', status !== 'pending');
    $('#pause-button').textContent = status === 'paused' ? 'Continue sharing' : 'Pause';
    $('#pause-button').onclick = () => control(status === 'paused' ? 'resume' : 'pause', 'recipient');
    $('#stop-button').onclick = () => control('stop', 'recipient');
    if (status !== 'active') stopGps();
    else if (state.watchId === null) startGps();
  }
}
function updateLocation(location) {
  if (!location) return;
  state.session.location = location;
  if ($('#owner-updated')) {
    $('#owner-updated').textContent = new Date(location.timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    $('#owner-coordinates').textContent = `${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)} · ±${Math.round(location.accuracy)} m`;
  }
  if ($('#map-empty')) $('#map-empty').classList.add('hidden');
  if (!state.map) return;
  const position = { lat: location.latitude, lng: location.longitude };
  if (!state.marker) {
    const pin = document.createElement('div');
    pin.className = 'map-pin';
    pin.innerHTML = `<span class="pin-pulse"></span><span class="pin-initial">${escapeHtml((state.session.displayName || 'R').charAt(0).toUpperCase())}</span>`;
    state.marker = new google.maps.marker.AdvancedMarkerElement({ map: state.map, position, content: pin, title: state.session.displayName || 'Recipient' });
    state.info = new google.maps.InfoWindow();
    state.marker.addListener('click', () => {
      const current = state.session.location;
      state.info.setContent(`<div style="font:12px 'DM Sans',sans-serif;min-width:190px"><strong>${escapeHtml(state.session.displayName || 'Recipient')}</strong><p style="margin:8px 0 4px">Lat ${current.latitude.toFixed(5)} · Lng ${current.longitude.toFixed(5)}</p><p style="margin:0;color:#697771">±${Math.round(current.accuracy)} m accuracy<br>Updated ${new Date(current.timestamp).toLocaleString()}</p></div>`);
      state.info.open({ anchor: state.marker, map: state.map });
    });
  } else {
    animateMarker(position);
  }
  state.markerPosition = position;
  state.map.panTo(position);
  if ($('#map-empty')) $('#map-empty').classList.toggle('hidden', state.session.status === 'active');
}
function animateMarker(target) {
  if (state.markerAnimation) cancelAnimationFrame(state.markerAnimation);
  const current = state.marker.position;
  const start = current ? {
    lat: typeof current.lat === 'function' ? current.lat() : current.lat,
    lng: typeof current.lng === 'function' ? current.lng() : current.lng
  } : (state.markerPosition || target);
  const startedAt = performance.now();
  const duration = 500;
  const step = (now) => {
    const progress = Math.min(1, (now - startedAt) / duration);
    const eased = progress * (2 - progress);
    state.marker.position = {
      lat: start.lat + (target.lat - start.lat) * eased,
      lng: start.lng + (target.lng - start.lng) * eased
    };
    if (progress < 1) state.markerAnimation = requestAnimationFrame(step);
    else state.markerAnimation = null;
  };
  state.markerAnimation = requestAnimationFrame(step);
}
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
async function initMap() {
  if (!$('#map')) return;
  if (!state.config?.mapsKey) {
    $('#map-empty').querySelector('strong').textContent = 'Google Maps is not configured';
    $('#map-empty').querySelector('span').textContent = 'Add a Maps JavaScript API key to the server environment.';
    return;
  }
  try {
    await new Promise((resolve, reject) => {
      if (window.google?.maps?.importLibrary) return resolve();
      const script = document.createElement('script');
      script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(state.config.mapsKey)}&v=weekly&libraries=marker&loading=async`;
      script.async = true;
      script.onload = resolve;
      script.onerror = () => reject(new Error('Google Maps could not be loaded.'));
      document.head.append(script);
    });
    await google.maps.importLibrary('maps');
    await google.maps.importLibrary('marker');
    state.map = new google.maps.Map($('#map'), {
      center: { lat: 39.5, lng: -98.35 }, zoom: 4, mapId: state.config.mapId,
      mapTypeControl: false, streetViewControl: false, fullscreenControl: true,
      clickableIcons: false, gestureHandling: 'greedy'
    });
    if (state.session?.location) updateLocation(state.session.location);
  } catch (error) {
    toast(error.message);
    $('#map-empty').querySelector('strong').textContent = 'Map unavailable';
    $('#map-empty').querySelector('span').textContent = 'Add a valid Google Maps JavaScript API key to enable the map.';
  }
}
function applySession(session) {
  state.session = session;
  if (state.role === 'owner') {
    $('#owner-recipient').textContent = session.displayName || (session.status === 'pending' ? 'Waiting for recipient' : 'Authorized recipient');
    $('#owner-avatar').textContent = (session.displayName || '•').charAt(0).toUpperCase();
    $('#owner-phone').textContent = session.recipientPhone || '';
    $('#owner-purpose').textContent = session.purpose;
    $('#owner-expires').textContent = new Date(session.expiresAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    if (session.location) updateLocation(session.location);
    $('#map-empty').classList.toggle('hidden', session.status === 'active' && Boolean(session.location));
  }
  if (state.role === 'recipient') {
    $('#recipient-name').textContent = session.requesterName;
    $('#recipient-avatar').textContent = session.requesterName.charAt(0).toUpperCase();
    $('#recipient-purpose').textContent = session.purpose;
    $('#recipient-duration').textContent = `${session.durationHours} hour${session.durationHours === 1 ? '' : 's'} · expires ${new Date(session.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  }
  setStatus(session.status);
}
function connectSocket() {
  if (state.socket) state.socket.close();
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${protocol}//${location.host}/live`);
  state.socket = socket;
  socket.addEventListener('open', () => {
    socket.send(JSON.stringify({ id: state.id, token: state.token }));
    if (state.role === 'owner' && state.session?.status === 'active') $('#map-status').textContent = 'Live location';
  });
  socket.addEventListener('message', (message) => {
    const event = JSON.parse(message.data);
    if (event.type === 'session') applySession(event.session);
    if (event.type === 'location') updateLocation(event.location);
  });
  socket.addEventListener('close', () => {
    if (state.role === 'owner' && state.session?.status === 'active') $('#map-status').textContent = 'Reconnecting…';
    if (state.token) setTimeout(connectSocket, 2500);
  });
}
async function control(action, role) {
  try {
    const result = await api(`/api/sessions/${state.id}/control/${action}`, { role });
    applySession({ ...state.session, status: result.status });
    if (action === 'stop' || action === 'deny') toast('Location sharing has been stopped.');
  } catch (error) { toast(error.message); }
}
function startGps() {
  if (!('geolocation' in navigator)) {
    $('#consent-error').textContent = 'This browser does not support location sharing.';
    return;
  }
  if (state.watchId !== null) return;
  state.watchId = navigator.geolocation.watchPosition(async (position) => {
    if (state.session?.status !== 'active') return;
    if (Date.now() - state.lastLocationSentAt < 5000) return;
    const coords = position.coords;
    state.lastLocationSentAt = Date.now();
    try {
      await api(`/api/sessions/${state.id}/location`, {
        latitude: coords.latitude, longitude: coords.longitude,
        accuracy: coords.accuracy, timestamp: position.timestamp
      });
    } catch (error) {
      $('#consent-error').textContent = error.message;
      if ([401, 409, 410].includes(error.status)) stopGps();
    }
  }, (error) => {
    $('#consent-error').textContent = error.code === 1
      ? 'Location permission was denied. Sharing cannot start without it.'
      : error.code === 2 ? 'Your device could not determine a location. Check GPS and try again.'
      : 'Location timed out. Keep this page open and try again.';
    if (error.code === 1) control('stop', 'recipient');
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
}
function stopGps() {
  if (state.watchId !== null) navigator.geolocation.clearWatch(state.watchId);
  state.watchId = null;
}
async function initialize() {
  state.config = await fetch('/api/config', { cache: 'no-store' }).then((response) => response.json());
  const params = new URLSearchParams(location.hash.slice(1));
  const ownerToken = params.get('owner');
  const recipientToken = params.get('share');
  const id = params.get('id');
  if (!id || (!ownerToken && !recipientToken)) {
    history.replaceState(null, '', location.pathname);
    showView('create-view');
    return;
  }
  state.id = id;
  state.token = ownerToken || recipientToken;
  state.role = ownerToken ? 'owner' : 'recipient';
  try {
    state.session = await api(`/api/sessions/${id}`);
    showView(state.role === 'owner' ? 'owner-view' : 'recipient-view');
    applySession(state.session);
    if (state.role === 'owner') {
      state.inviteUrl = localStorage.getItem(`waypoint-invite-${id}`) || '';
      $('#share-url').textContent = state.inviteUrl || 'Invitation link is available on the device where it was created.';
      $('#copy-link').disabled = !state.inviteUrl;
      $('#share-link').disabled = !state.inviteUrl;
    }
    if (state.role === 'owner') await initMap();
    connectSocket();
  } catch (error) {
    showView(state.role === 'owner' ? 'owner-view' : 'recipient-view');
    if (recipientToken) {
      $('#allow-button').classList.add('hidden');
      $('#deny-button').classList.add('hidden');
      $('#consent-error').textContent = error.message;
    }
    toast(error.message);
  }
}

$('#create-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const error = $('#create-error');
  error.textContent = '';
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  button.textContent = 'Creating secure link…';
  try {
    const data = await api('/api/sessions', Object.fromEntries(new FormData(event.currentTarget)));
    state.inviteUrl = data.recipientUrl;
    localStorage.setItem(`waypoint-invite-${data.id}`, data.recipientUrl);
    state.id = data.id;
    state.token = new URL(data.ownerUrl).hash.slice(1).split('&')[0].split('=')[1];
    state.role = 'owner';
    history.replaceState(null, '', `#owner=${encodeURIComponent(data.ownerUrl.split('#owner=')[1].split('&')[0])}&id=${data.id}`);
    await initialize();
  } catch (reason) { error.textContent = reason.message; }
  finally { button.disabled = false; button.innerHTML = 'Generate private link <span>→</span>'; }
});
$('#allow-button').addEventListener('click', async () => {
  $('#consent-error').textContent = '';
  if (!navigator.geolocation) { $('#consent-error').textContent = 'This browser does not support GPS location sharing.'; return; }
  try {
    await api(`/api/sessions/${state.id}/authorize`, { displayName: $('#display-name').value.trim() });
    applySession({ ...state.session, status: 'active' });
    startGps();
  } catch (error) { $('#consent-error').textContent = error.message; }
});
$('#deny-button').addEventListener('click', () => control('deny', 'recipient'));
$('#history-toggle').addEventListener('click', async () => {
  const list = $('#history-list');
  if (!list.classList.contains('hidden')) {
    list.classList.add('hidden');
    $('#history-toggle').textContent = 'View recent locations';
    return;
  }
  try {
    const history = await api(`/api/sessions/${state.id}/history`);
    list.replaceChildren();
    if (!history.length) {
      const empty = document.createElement('p');
      empty.textContent = 'No location history yet.';
      list.append(empty);
    } else {
      history.slice(0, 10).forEach((location) => {
        const row = document.createElement('button');
        row.className = 'history-item';
        row.textContent = `${new Date(location.timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · ${location.latitude.toFixed(4)}, ${location.longitude.toFixed(4)}`;
        row.onclick = () => {
          const position = { lat: location.latitude, lng: location.longitude };
          state.map?.panTo(position);
          if (state.map) state.map.setZoom(Math.max(state.map.getZoom(), 15));
        };
        list.append(row);
      });
    }
    list.classList.remove('hidden');
    $('#history-toggle').textContent = 'Hide recent locations';
  } catch (error) { toast(error.message); }
});
$('#copy-link').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#share-url').textContent); toast('Invitation link copied.'); }
  catch { toast('Copy was blocked. Select and copy the link.'); }
});
$('#share-link').addEventListener('click', async () => {
  const url = $('#share-url').textContent;
  if (navigator.share) {
    try { await navigator.share({ title: 'Share your live location', text: `I'd like to see your location: ${state.session.purpose}`, url }); }
    catch (error) { if (error.name !== 'AbortError') toast('Unable to open the share sheet.'); }
  } else {
    try { await navigator.clipboard.writeText(url); toast('Invitation link copied.'); }
    catch { toast('Copy was blocked. Select and copy the link.'); }
  }
});
$('#theme-toggle').addEventListener('click', () => {
  document.body.classList.toggle('dark');
  localStorage.setItem('waypoint-theme', document.body.classList.contains('dark') ? 'dark' : 'light');
});
if (localStorage.getItem('waypoint-theme') === 'dark') document.body.classList.add('dark');
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.role === 'recipient' && state.session?.status === 'active' && state.watchId === null) startGps();
});
window.addEventListener('hashchange', () => { if (!state.id) initialize(); });
initialize().catch((error) => toast(error.message));
