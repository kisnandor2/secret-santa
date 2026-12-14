// Valid parsed inputs for the store, and valid request bodies for the HTTP API
export const DAY_MS = 86_400_000;

/** Parsed event settings ending `days` after `now` (fake timers start at 0). */
export const eventSettings = ({ now = 0, days = 7, ...overrides } = {}) => ({
  name: 'Office party', endDate: '2026-12-20', timeZone: 'UTC', endsAt: now + days * DAY_MS,
  theme: 'classic', accent: null, emoji: null, banner: null, ...overrides,
});

/** Parsed participant fields, as validate.parseInviteBody would produce them. */
export const person = (name, funFact = '') => {
  const email = `${name.toLowerCase()}@example.com`;
  return { name, nameKey: name.toLowerCase(), email, emailKey: email, funFact };
};

/** Parsed create body, as validate.parseCreateBody would produce it. */
export const hostInput = ({ participate = true, name = 'Host', funFact = 'hf', event = eventSettings() } = {}) => ({
  participate, ...person(name, participate ? funFact : ''), event,
});

/** UTC calendar date `days` from the real now, for request bodies checked against Date.now(). */
export const futureDate = (days = 7) => new Date(Date.now() + days * DAY_MS).toISOString().slice(0, 10);

/** POST /api/sessions body. */
export const createBody = ({ participate = true, name = 'Host', funFact = 'hosts', event = {} } = {}) => ({
  participate, name, email: `${name.toLowerCase()}@example.com`, funFact,
  event: { name: 'Office party', endDate: futureDate(), timeZone: 'UTC', ...event },
});
