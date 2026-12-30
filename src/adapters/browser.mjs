// BrowserEngineAdapter and BrowserAutomationAdapter.
import { AdapterError, notAvailable, notIntegrated, stubAdapter } from './contracts.mjs';

export const ELECTRON_CHANNELS = [
  'gw:tabs:create', 'gw:tabs:close', 'gw:tabs:activate', 'gw:tabs:navigate',
  'gw:tabs:back', 'gw:tabs:forward', 'gw:tabs:reload', 'gw:tabs:bounds',
  'gw:tabs:visible', 'gw:context:page',
];

// BrowserEngineAdapter backed by the Electron preload bridge (desktop/main.mjs).
export function createElectronBridgeAdapter(gw) {
  if (!gw || !gw.tabs) throw new AdapterError('E_BRIDGE', 'Electron bridge (window.gw) is missing. Run inside the desktop shell: npm run desktop');
  return {
    meta: {
      name: 'browserEngine', implementation: 'electron-webshell', available: true,
      notes: 'Wraps the preload bridge. Each tab is a sandboxed WebContentsView in desktop/main.mjs.',
    },
    capabilities() {
      return { engine: 'electron', realTabs: true, sandbox: 'WebContentsView + contextIsolation', channels: ELECTRON_CHANNELS };
    },
    async createTab({ url = '' } = {}) { const r = await gw.tabs.create({ url }); return { id: r?.id || null }; },
    async closeTab(id) { return gw.tabs.close({ id }); },
    async activateTab(id) { return gw.tabs.activate({ id }); },
    async navigate(id, url) { return gw.tabs.navigate({ id, url }); },
    async reload(id) { return gw.tabs.reload({ id }); },
    async back(id) { return gw.tabs.back({ id }); },
    async forward(id) { return gw.tabs.forward({ id }); },
    setBounds(bounds) { gw.tabs.setBounds(bounds); return { ok: true }; },
    async getPageContext(id) { return gw.context.page({ id }); },
  };
}

export function createUnavailableBrowserEngineAdapter(reason = 'Desktop shell only. Start with: npm run desktop (needs Electron and a display)') {
  return stubAdapter('browserEngine', 'unavailable', reason);
}

// BrowserAutomationAdapter: planned driver is Playwright 1.66.x (Apache-2.0).
// The driver object is injected so the adapter contract can be tested without browsers.
export function createBrowserAutomationAdapter({ driver = null, reason } = {}) {
  const meta = {
    name: 'browserAutomation',
    implementation: driver ? (driver.name || 'external-driver') : 'not-integrated',
    available: Boolean(driver),
    notes: driver ? 'External driver injected.' : (reason || 'Planned: Playwright (Apache-2.0). Install: npm install playwright && npx playwright install chromium'),
  };
  const need = () => {
    if (!driver) throw notIntegrated('browserAutomation', 'driver', 'No automation driver is installed.');
    return driver;
  };
  return {
    meta,
    available() { return Boolean(driver); },
    async open(options) { return need().open(options || {}); },
    async close(sessionId) { return need().close(sessionId); },
    async act(sessionId, instruction) { return need().act(sessionId, instruction); },
    async observe(sessionId) { return need().observe(sessionId); },
    async extract(sessionId, query) { return need().extract(sessionId, query); },
  };
}

export { notAvailable };
