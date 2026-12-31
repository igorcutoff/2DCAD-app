/** The "Buy me a coffee" button: at the top right of the window and at the bottom left of Welcome. It opens the page in the computer's own browser. */
import { icon } from './icons.js';
import { serverHasCoffee, serverCoffee } from '../io/localfiles.js';

/** The maker's page. While this is empty there is no button anywhere. */
export const COFFEE_URL = 'https://buymeacoffee.com/igorcutoff';

export function coffeeButton(size = 16) {
  if (!COFFEE_URL) return null;
  const a = document.createElement('a'); a.className = 'coffee-btn'; a.href = COFFEE_URL; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.draggable = false;
  a.title = 'Support 2DCAD: opens a page in your browser'; a.innerHTML = `${icon('coffee', size)}<span>Buy me a coffee</span>`;
  let launcher = false; serverHasCoffee().then((yes) => { launcher = yes; });
  a.addEventListener('click', (e) => { if (!launcher) return; e.preventDefault(); serverCoffee().catch(() => window.open(COFFEE_URL, '_blank', 'noopener')); }); // the plain link still works if the launcher cannot
  return a;
}
