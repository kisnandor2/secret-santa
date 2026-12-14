// Event themes: the ids the client styles by — see plan-impl.md §5.4
export const THEMES = Object.freeze([
  Object.freeze({ id: 'classic', label: 'Classic Christmas' }),
  Object.freeze({ id: 'frost', label: 'Winter frost' }),
  Object.freeze({ id: 'cabin', label: 'Cosy cabin' }),
  Object.freeze({ id: 'minimal', label: 'Minimal' }),
]);

export const themeById = (id) => THEMES.find((t) => t.id === id) ?? null;
