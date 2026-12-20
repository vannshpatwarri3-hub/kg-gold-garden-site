import { $, $$ } from './lib.js';

/** Reveal-on-scroll. Elements animate once, then stop being observed. */
export function initReveal() {
  const items = $$('.reveal');
  items.forEach((el) => {
    const d = el.dataset.revealDelay;
    if (d) el.style.setProperty('--reveal-delay', d);
  });

  if (!('IntersectionObserver' in window)) {
    items.forEach((el) => el.classList.add('is-in'));
    return;
  }

  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('is-in');
        io.unobserve(entry.target);
      }
    },
    { rootMargin: '0px 0px -12% 0px', threshold: 0.08 }
  );

  items.forEach((el) => io.observe(el));
}

/** Nav: condenses on scroll, highlights the section you're in, mobile menu. */
export function initNav() {
  const nav = $('#nav');
  const toggle = $('#navToggle');
  const menu = $('#mobileMenu');
  const links = $$('.nav__links a');

  const onScroll = () => nav.classList.toggle('is-stuck', window.scrollY > 24);
  onScroll();
  window.addEventListener('scroll', onScroll, { passive: true });

  const closeMenu = () => {
    nav.classList.remove('is-open');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-label', 'Open menu');
    menu.hidden = true;
  };

  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') === 'true';
    if (open) return closeMenu();
    nav.classList.add('is-open');
    toggle.setAttribute('aria-expanded', 'true');
    toggle.setAttribute('aria-label', 'Close menu');
    menu.hidden = false;
  });

  // One sub-list open at a time, so the menu never grows taller than the screen.
  menu.addEventListener('click', (e) => {
    const btn = e.target.closest('.nav__group-btn');
    if (btn) {
      const open = btn.getAttribute('aria-expanded') === 'true';
      menu.querySelectorAll('.nav__group-btn').forEach((b) => {
        b.setAttribute('aria-expanded', 'false');
        document.getElementById(b.getAttribute('aria-controls')).hidden = true;
      });
      if (!open) {
        btn.setAttribute('aria-expanded', 'true');
        document.getElementById(btn.getAttribute('aria-controls')).hidden = false;
      }
      return;
    }
    const link = e.target.closest('a');
    if (!link) return;
    // The biscuits sit in a sideways row on phones, so scroll both ways to the chosen one.
    const card = /^#bullion-\d+g$/.test(link.getAttribute('href') ?? '')
      ? document.querySelector(link.getAttribute('href'))
      : null;
    if (card) {
      e.preventDefault();
      history.replaceState(null, '', link.getAttribute('href'));
      closeMenu();
      card.scrollIntoView({ behavior: 'auto', block: 'start', inline: 'start' });
      return;
    }
    closeMenu();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeMenu();
  });

  window.addEventListener('resize', () => {
    if (window.innerWidth > 860) closeMenu();
  });

  // Active-section highlighting
  const sections = links
    .map((a) => document.querySelector(a.getAttribute('href')))
    .filter(Boolean);

  if (sections.length && 'IntersectionObserver' in window) {
    const spy = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          links.forEach((a) =>
            a.classList.toggle('is-active', a.getAttribute('href') === `#${entry.target.id}`)
          );
        }
      },
      { rootMargin: '-45% 0px -50% 0px' }
    );
    sections.forEach((s) => spy.observe(s));
  }
}

/** Smooth in-page scrolling that also moves keyboard focus (a11y). */
export function initAnchors() {
  document.addEventListener('click', (e) => {
    const link = e.target.closest('a[href^="#"]');
    if (!link) return;
    const id = link.getAttribute('href');
    if (id === '#' || id.length < 2) return;
    const target = document.querySelector(id);
    if (!target) return;

    e.preventDefault();
    target.scrollIntoView({
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      block: 'start',
    });
    // Move focus without a second jump.
    target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
    target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true });
    history.replaceState(null, '', id);
  });
}

export function scrollToId(id) {
  const el = document.querySelector(id);
  if (!el) return;
  el.scrollIntoView({
    behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    block: 'start',
  });
}
