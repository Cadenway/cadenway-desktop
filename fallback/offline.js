// The page the window opens on: it asks the shell to probe the web application and open it, and
// says why it cannot when it cannot. The copy comes from `locale/`: English by default, the French
// catalog for a French system language. The page holds no other logic; the shell decides what
// opens (src-tauri/src/connect.rs).

/** Seconds before each new attempt after a failure; the last one repeats. */
const RETRY_DELAYS = [5, 15, 60];

/**
 * Seconds this page may stay after the shell accepted to open the application. The shell only
 * queues the navigation: an answer that does not replace the page (a 204, a redirect the webview
 * cancels) leaves the person here, so the retries come back.
 */
const NAVIGATION_GRACE = 30;

/** Messages shown for each refusal reason of the `connect` command. */
const REASON_MESSAGES = {
  unreachable: 'unreachable',
  unavailable: 'unavailable',
};

const detail = document.querySelector('.detail');
// Apart from the live status, so a screen reader is not told every second.
const next = document.querySelector('.countdown');
const retry = document.querySelector('.retry');
let messages = {};
let failures = 0;
let timer = 0;
let countdown = 0;
let connecting = false;

/** Loads the catalog of the system language, English when it has none or cannot be read. */
async function loadMessages() {
  const french = navigator.languages.some((language) => /^fr(-|$)/i.test(language));
  document.documentElement.lang = french ? 'fr' : 'en';
  const english = await readCatalog('locale/messages.json');
  const local = french ? await readCatalog('locale/messages.fr.json') : {};
  return { ...english, ...local };
}

async function readCatalog(path) {
  try {
    const response = await fetch(path);
    return response.ok ? await response.json() : {};
  } catch {
    return {};
  }
}

function text(key, values = {}) {
  const template = messages[key] ?? '';
  return template.replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? ''));
}

function translatePage() {
  for (const element of document.querySelectorAll('[data-message]')) {
    const value = text(element.dataset.message);
    if (value) element.textContent = value;
  }
  document.title = 'Cadenway';
}

/** Asks the shell to open the application; on success the window leaves this page. */
async function connect() {
  if (connecting) return;
  connecting = true;
  clearTimeout(timer);
  clearInterval(countdown);
  retry.hidden = true;
  next.textContent = '';
  detail.textContent = text('connecting');
  try {
    await window.__TAURI_INTERNALS__.invoke('connect');
    failures = 0;
    timer = setTimeout(() => {
      failures += 1;
      showFailure('navigation');
    }, NAVIGATION_GRACE * 1000);
  } catch (error) {
    failures += 1;
    showFailure(error?.reason);
  } finally {
    connecting = false;
  }
}

function showFailure(reason) {
  const delay = RETRY_DELAYS[Math.min(failures, RETRY_DELAYS.length) - 1];
  let remaining = delay;
  const render = () => {
    next.textContent = text('nextAttempt', { seconds: remaining });
  };
  detail.textContent = text(REASON_MESSAGES[reason] ?? 'failed');
  render();
  retry.hidden = false;
  countdown = setInterval(() => {
    remaining -= 1;
    if (remaining > 0) render();
  }, 1000);
  timer = setTimeout(connect, delay * 1000);
}

retry.addEventListener('click', connect);
// The system says the network is back: no need to wait for the next attempt.
window.addEventListener('online', connect);

messages = await loadMessages();
translatePage();
connect();
