import { h } from './dom.js';
import { colorIndexFor, initials } from './format.js';
import { BUDDY_ID } from '../state/messages.js';

export const LOGO_URL = '/assets/images/gemchat.webp';

/**
 * Avatar: the user's picture (falls back to initials if it fails to load), coloured initials,
 * or the GemChat logo for Buddy.
 * @param {{ uid?: string, name?: string, email?: string | null, picture?: string | null, isBot?: boolean }} person
 * @param {{ size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl' }} [opts]
 */
export function createAvatar(person, { size = 'md' } = {}) {
  const isBuddy = person?.uid === BUDDY_ID || person?.isBot;
  const root = h('span', {
    class: ['avatar', `avatar--${size}`, isBuddy && 'avatar--bot'],
    'aria-hidden': 'true',
  });

  const showInitials = () => {
    root.classList.add('avatar--initials', `avatar--c${colorIndexFor(person?.uid)}`);
    root.replaceChildren(document.createTextNode(initials(person?.name, person?.email)));
  };

  const src = isBuddy ? LOGO_URL : person?.picture;
  if (src && /^(https?:\/\/|\/)/i.test(src)) {
    const img = h('img', {
      src,
      alt: '',
      loading: 'lazy',
      decoding: 'async',
      referrerpolicy: 'no-referrer',
      draggable: 'false',
    });
    img.addEventListener('error', showInitials, { once: true });
    root.appendChild(img);
  } else {
    showInitials();
  }
  return root;
}
