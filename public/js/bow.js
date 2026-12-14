// The bow on every gift box; its colours come from the theme — see plan-impl.md §8.7
const SVG = 'http://www.w3.org/2000/svg';

function svg(tag, attrs) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

// two loops with their shaded insides, two tails with a v-cut, and the knot on top; centred on (50, 30)
const PARTS = Object.freeze([
  ['bow-tail', 'M46 31 L33 58 L39 55 L43 60 L50 33 Z M54 31 L67 58 L61 55 L57 60 L50 33 Z'],
  ['bow-loop', 'M50 30 C38 5 9 1 7 18 C5 33 31 37 50 30 Z M50 30 C62 5 91 1 93 18 C95 33 69 37 50 30 Z'],
  ['bow-shade', 'M50 30 C41 14 22 11 19 20 C17 27 33 32 50 30 Z M50 30 C59 14 78 11 81 20 C83 27 67 32 50 30 Z'],
  ['bow-knot', 'M44 23 H56 A4 4 0 0 1 60 27 V33 A4 4 0 0 1 56 37 H44 A4 4 0 0 1 40 33 V27 A4 4 0 0 1 44 23 Z'],
]);

export function bow() {
  const node = svg('svg', { class: 'bow', viewBox: '0 0 100 60', 'aria-hidden': 'true', focusable: 'false' });
  for (const [cls, d] of PARTS) node.append(svg('path', { class: cls, d }));
  return node;
}
