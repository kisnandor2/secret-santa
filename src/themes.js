// Event themes: ids the client styles by, plus the colours themed emails use
const deepFreeze = (o) => {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
};

export const THEMES = deepFreeze([
  {
    id: 'classic',
    label: 'Classic Christmas',
    email: { background: '#7a1020', surface: '#fffaf3', text: '#2b1a12', muted: '#6b5446', accent: '#c8102e' },
  },
  {
    id: 'frost',
    label: 'Winter frost',
    email: { background: '#1d3557', surface: '#f4f9ff', text: '#13263f', muted: '#4f6582', accent: '#2a7ab8' },
  },
  {
    id: 'cabin',
    label: 'Cosy cabin',
    email: { background: '#3e2a1e', surface: '#fbf4ea', text: '#2e2118', muted: '#6e5a48', accent: '#2f6b3a' },
  },
  {
    id: 'minimal',
    label: 'Minimal',
    email: { background: '#f2f2f2', surface: '#ffffff', text: '#1a1a1a', muted: '#666666', accent: '#333333' },
  },
]);

export const DEFAULT_THEME = 'classic';

export const themeById = (id) => THEMES.find((t) => t.id === id) ?? null;
