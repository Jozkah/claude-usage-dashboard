// Brings all closed Claude Desktop profiles up to date right before one of them opens.
// The running dashboard already knows every chat and needs a moment; without it this reads them all, which takes seconds.
import { createDesktopSync } from '../server/desktop-sync.js';

async function askDashboard() {
  try {
    const response = await fetch(`http://127.0.0.1:${process.env.PORT || 4777}/api/chats/sync-desktop`, { method: 'POST', signal: AbortSignal.timeout(90_000) });
    return response.ok ? await response.json() : null;
  } catch { return null; } // not running
}

try {
  const result = await askDashboard() || await createDesktopSync().sync({ settleMs: 0 });
  const count = (values) => Object.values(values || {}).reduce((total, n) => total + n, 0);
  console.log(`Chats: ${count(result.copied)} copied, ${count(result.updated)} updated; sidebars updated: ${result.sidebars ?? 0}`);
} catch (error) {
  console.error(`Profile bootstrap failed: ${error.message}`);
  process.exitCode = 1;
}
