export function nextSessionStatus(current, action) {
  const transitions = {
    pause: { active: 'paused' },
    resume: { paused: 'active' },
    stop: { pending: 'stopped', active: 'stopped', paused: 'stopped' },
    deny: { pending: 'denied' }
  };
  return transitions[action]?.[current] || null;
}

export function validateLocation({ latitude, longitude, accuracy, timestamp }, now = Date.now()) {
  if (![latitude, longitude, accuracy].every(Number.isFinite) ||
      latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 ||
      accuracy < 0 || accuracy > 100000) {
    return null;
  }
  return {
    latitude,
    longitude,
    accuracy,
    timestamp: Number.isFinite(timestamp) ? Math.min(now, timestamp) : now
  };
}
