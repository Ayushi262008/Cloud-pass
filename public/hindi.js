(() => {
const hindi = localStorage.getItem('siteLang') === 'hi';

// Kanpur page's own language button is replaced by this one
const own = document.getElementById('lang');
if (own) {
  if (!hindi && !own.textContent.includes('हिन्दी')) own.click();
  own.style.display = 'none';
}

let btn = document.getElementById('hiBtn');
if (!btn) {
  btn = document.createElement('button');
  btn.id = 'hiBtn';
  btn.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:9999;background:#105c50;color:#fff;border:0;border-radius:999px;padding:14px 24px;font-size:16px;cursor:pointer';
  document.body.appendChild(btn);
}
btn.textContent = hindi ? 'English' : 'हिन्दी';
btn.onclick = () => {
  localStorage.setItem('siteLang', hindi ? 'en' : 'hi');
  location.reload();
};
if (!hindi) return;

const done = new Map();    // English -> Hindi
const output = new Set();  // Hindi already placed on the page
let busy = false, again = false;

// Corrections for words the translator gets wrong
const fixed = {
  'CloudPass': 'CloudPass',
  'Large text': 'बड़े अक्षर',
  'IIT': 'आईआईटी',
  'IIT Kanpur': 'आईआईटी कानपुर'
};
Object.entries(fixed).forEach(([en, hi]) => { done.set(en, hi); output.add(hi); });
const tidy = t => t.replace(/बादल गुजरा|क्लाउडपास/g, 'CloudPass').replace(/ईं?ट(?=[ -]*कानपुर)/g, 'आईआईटी');

// Skip Hindi, numbers, emails and the computer name
const needs = t => /[A-Za-z]{2}/.test(t) && !t.includes('@') && !t.includes('DESKTOP-') && !output.has(t);

function collect() {
  const items = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const parent = node.parentElement;
    if (parent.closest('script, style, textarea, #hiBtn, [translate="no"], .leaflet-container')) continue;
    const text = node.nodeValue.trim();
    if (!needs(text)) continue;
    const target = node;
    items.push({ text, set: hi => {
      if (target.parentElement && target.parentElement.tagName === 'OPTION') {
        target.parentElement.setAttribute('value', target.parentElement.value);
      }
      target.nodeValue = target.nodeValue.replace(text, () => hi);
    } });
  }
  document.querySelectorAll('[placeholder]').forEach(el => {
    const text = el.placeholder.trim();
    if (needs(text)) items.push({ text, set: hi => { el.placeholder = hi; } });
  });
  return items;
}

async function translate() {
  if (busy) { again = true; return; }
  busy = true;
  try {
    const items = collect();
    const missing = [...new Set(items.map(i => i.text).filter(t => !done.has(t)))];
    for (let i = 0; i < missing.length; i += 40) {
      const texts = missing.slice(i, i + 40);
      const reply = await fetch('/api/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ texts })
      });
      if (!reply.ok) throw new Error('Translate failed: ' + reply.status);
      const { out } = await reply.json();
      texts.forEach((t, n) => { const hi = tidy(out[n]); done.set(t, hi); output.add(hi.trim()); });
    }
    items.forEach(i => { if (done.has(i.text)) i.set(done.get(i.text)); });
  } catch (error) {
    console.error(error);
  }
  busy = false;
  if (again) { again = false; translate(); }
}

let timer;
new MutationObserver(() => {
  clearTimeout(timer);
  timer = setTimeout(translate, 200);
}).observe(document.body, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['placeholder'] });
translate();
})();
