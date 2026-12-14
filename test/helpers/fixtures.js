// Valid parsed inputs for the store, and valid request bodies for the HTTP API
/** Parsed participant fields, as validate.parseJoinBody would produce them. */
export const person = (name, funFact = '') => ({ name, nameKey: name.toLowerCase(), funFact });

/** Parsed create input, as validate.parseCreateBody would produce it. */
export const hostInput = ({ participate = true, name = 'Host', funFact = 'hf', event = {} } = {}) => ({
  participate,
  event: { name: null, game: null, theme: null, banner: null, ...event },
  ...(participate ? person(name, funFact) : {}),
});

/** POST /api/sessions body. */
export const createBody = (overrides = {}) => ({ participate: true, name: 'Host', funFact: 'hosts', ...overrides });
