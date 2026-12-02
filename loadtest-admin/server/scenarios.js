// Scenario = how browser sessions are released over time. All sessions stay logged in until the test ends.
export const SCENARIOS = {
  custom:    { label: 'Custom (linear ramp)', min: 1, max: 1000, defaults: { users: 3, rampUpMinutes: 1, durationMinutes: 2 } },
  smoke:     { label: 'Smoke (3 users)', min: 3, max: 3, defaults: { users: 3, rampUpMinutes: 0.5, durationMinutes: 1 } },
  low:       { label: 'Low (10-100 users, linear ramp)', min: 10, max: 100, defaults: { users: 10, rampUpMinutes: 1, durationMinutes: 3 } },
  gradual:   { label: 'Gradual (100-1000 users, 10 steps)', min: 100, max: 1000, defaults: { users: 100, rampUpMinutes: 10, durationMinutes: 10 } },
  threshold: { label: 'Threshold (add users step by step until the site shows strain)', min: 4, max: 1000, defaults: { users: 50, rampUpMinutes: 2.5, durationMinutes: 1 } },
  spike:     { label: 'Spike (10% baseline, then sudden surge)', min: 10, max: 1000, defaults: { users: 100, rampUpMinutes: 2, durationMinutes: 5 } },
  stability: { label: 'Stability (hold load over time)', min: 1, max: 1000, defaults: { users: 3, rampUpMinutes: 0.5, durationMinutes: 2 } },   // short first test; raise users and minutes for longer holds
};

/** Returns start offsets (ms from test start) for each of `users` sessions. */
export function startOffsets(scenario, users, rampMs, opts = {}) {
  const out = [];
  if (scenario === 'threshold') { // groups of `stepSize` users, one group per step, evenly spaced across the ramp
    const size = opts.stepSize || 10, steps = Math.ceil(users / size);
    for (let i = 0; i < users; i++) out.push(Math.round((Math.floor(i / size) * rampMs) / steps));
    return out;
  }
  if (scenario === 'gradual') {
    const steps = Math.min(10, users);
    for (let i = 0; i < users; i++) out.push(Math.round((Math.floor((i * steps) / users) * rampMs) / steps));
  } else if (scenario === 'spike') {
    const base = Math.max(1, Math.ceil(users * 0.1)), surge = users - base;
    for (let i = 0; i < base; i++) out.push(Math.round(((rampMs / 2) * i) / base));          // baseline ramps over first half
    for (let i = 0; i < surge; i++) out.push(Math.round(rampMs + (5000 * i) / Math.max(1, surge))); // sudden surge within ~5 s
  } else { // custom, smoke, low, stability: linear
    for (let i = 0; i < users; i++) out.push(users > 1 ? Math.round((rampMs * i) / users) : 0);
  }
  return out;
}

/** Spike surge happens at rampMs, so the planned run length must cover it. */
export const plannedMs = (scenario, rampMs, durationMs) => rampMs + durationMs + (scenario === 'spike' ? 5000 : 0);
