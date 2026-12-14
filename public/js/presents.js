// Gift boxes, the gift dialog and the delivery shuffle — see plan-impl.md §8.7
import { el } from './dom.js';
import { fireConfetti, reducedMotion } from './reveal.js';

const SVG = 'http://www.w3.org/2000/svg';

function svg(tag, attrs) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function bow() {
  const node = svg('svg', { class: 'bow', viewBox: '0 0 46 30', 'aria-hidden': 'true', focusable: 'false' });
  node.append(
    svg('path', { class: 'bow-loops', d: 'M23 15 C14 1 2 2 3 11 C4 19 16 17 23 15 Z M23 15 C32 1 44 2 43 11 C42 19 30 17 23 15 Z' }),
    svg('path', { class: 'bow-tails', d: 'M23 15 L15 29 M23 15 L31 29' }),
    svg('circle', { class: 'bow-knot', cx: '23', cy: '15', r: '3.4' }),
  );
  return node;
}

/**
 * A gift box: body, lid and bow. An opened one keeps its box, with the lid tipped open.
 * With `onOpen` it is a button; without, a picture.
 */
export function giftBox({ opened = false, label, onOpen = null, big = false, disabled = false } = {}) {
  const parts = [el('span', { class: 'box' }), el('span', { class: 'lid' }, bow())];
  const cls = ['present', opened && 'opened', big && 'big', onOpen && 'clickable'].filter(Boolean).join(' ');
  if (!onOpen) return el('span', { class: cls, role: 'img', 'aria-label': label }, parts);
  const button = el('button', { type: 'button', class: cls, 'aria-label': label, onclick: onOpen }, parts);
  button.disabled = disabled;
  return button;
}

const SHAKE = [
  { transform: 'rotate(0)' }, { transform: 'rotate(-6deg)' }, { transform: 'rotate(6deg)' }, { transform: 'rotate(0)' },
];

/**
 * One modal for reading a gift. show(text, { unwrap }) plays the unwrap first: the box shakes,
 * the lid flies off, then the text fills the dialog and scrolls. A click outside the dialog or
 * Escape closes it, which also stops an unwrap that is still playing.
 */
export function createGiftDialog() {
  const title = el('h2', { class: 'gift-dlg-title', id: 'gift-dlg-title' });
  const stage = el('div', { class: 'gift-dlg-stage' });
  const paper = el('div', { class: 'paper', tabindex: '0', hidden: '' });
  const dialog = el('dialog', { class: 'gift-dlg', 'aria-labelledby': 'gift-dlg-title' },
    el('div', { class: 'gift-dlg-body' }, title, stage, paper));
  let running = [];
  let run = 0;

  const stop = () => { for (const a of running) a.cancel(); running = []; };
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  dialog.addEventListener('close', stop);

  function showPaper() {
    stage.replaceChildren();
    paper.hidden = false;
    paper.scrollTop = 0;
    paper.focus({ preventScroll: true });
  }

  function animate(node, keyframes, options) {
    const a = node.animate(keyframes, options);
    running.push(a);
    return a.finished;
  }

  async function unwrap(mine) {
    const box = giftBox({ big: true, label: 'Unwrapping a gift' });
    stage.replaceChildren(box);
    const lid = box.querySelector('.lid');
    const body = box.querySelector('.box');
    try {
      await animate(box, SHAKE, { duration: 500, iterations: 3, easing: 'ease-in-out' });
      await Promise.all([
        animate(lid, [{ transform: 'none', opacity: 1 }, { transform: 'translate(-70px, -110px) rotate(-38deg)', opacity: 0 }],
          { duration: 900, easing: 'cubic-bezier(.3,.7,.2,1)', fill: 'forwards' }),
        animate(body, [{ transform: 'none', opacity: 1 }, { transform: 'translateY(30px) scale(.7)', opacity: 0 }],
          { duration: 900, easing: 'ease-in', fill: 'forwards' }),
      ]);
    } catch {
      return; // cancelled: the dialog closed mid-unwrap
    }
    if (mine !== run) return;
    showPaper();
    fireConfetti();
  }

  return {
    dialog,
    show(text, { unwrap: play = false, heading = 'A gift for you' } = {}) {
      stop();
      const mine = ++run;
      title.textContent = heading;
      paper.textContent = text;
      paper.hidden = true;
      if (!dialog.open) dialog.showModal();
      if (play && !reducedMotion()) unwrap(mine);
      else showPaper();
    },
    close: () => { if (dialog.open) dialog.close(); },
  };
}

function shuffled(n) {
  const a = [...Array(n).keys()];
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const centre = (r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });

/**
 * The delivery shuffle. Call it while the opened board is still on screen: it copies the boxes into
 * a layer of their own, so the page can move on to its next view. play(target) then shuffles them
 * between their places and sends them off into `target`. Purely visual: the order is random on every
 * screen and says nothing about who gets which gift.
 */
export function prepareDelivery(boxes) {
  if (reducedMotion() || boxes.length === 0) return null;
  const rects = boxes.map((b) => b.getBoundingClientRect());
  const layer = el('div', { class: 'flight', 'aria-hidden': 'true' });
  const clones = boxes.map((b, i) => {
    const clone = b.cloneNode(true);
    clone.removeAttribute('id');
    clone.className = `${b.className} in-flight`;
    Object.assign(clone.style, {
      left: `${rects[i].left}px`, top: `${rects[i].top}px`, width: `${rects[i].width}px`, height: `${rects[i].height}px`,
    });
    layer.append(clone);
    return clone;
  });
  document.body.append(layer);

  return {
    async play(target) {
      const order = shuffled(clones.length);
      const slot = (i) => {
        const to = rects[order[i]];
        return `translate(${to.left - rects[i].left}px, ${to.top - rects[i].top}px)`;
      };
      try {
        await Promise.all(clones.map((c, i) => c.animate(
          [{ transform: 'none' }, { transform: `${slot(i)} rotate(${(Math.random() - 0.5) * 16}deg)` }],
          { duration: 800, easing: 'ease-in-out', fill: 'forwards' }).finished));
        const dest = target ? centre(target.getBoundingClientRect()) : null;
        if (dest) {
          await Promise.all(clones.map((c, i) => {
            const start = centre(rects[i]);
            const offset = `translate(${dest.x - start.x}px, ${dest.y - start.y}px)`;
            return c.animate(
              [{ transform: slot(i), opacity: 1 }, { transform: `${offset} scale(.3)`, opacity: 0 }],
              { duration: 700, delay: i * 140, easing: 'cubic-bezier(.4,.1,.2,1)', fill: 'forwards' }).finished;
          }));
        }
      } catch {
        // an animation was cancelled; the layer goes either way
      } finally {
        layer.remove();
      }
    },
  };
}
