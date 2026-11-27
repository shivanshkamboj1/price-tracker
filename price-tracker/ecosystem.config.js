/**
 * PM2 process file — everything in one process (`dist/all.js`): API, workers,
 * scheduler and the built client on one origin.
 *
 *   pm2 startOrReload ecosystem.config.js --update-env && pm2 save
 *
 * To go back to separate processes (to scale workers, say), delete `pt` and
 * start `ecosystem.split.config.js` instead. Never run both at once.
 *
 * Secrets and settings still come from `.env` (read by the app at start-up);
 * only the values below are pinned here so a stray `.env` line cannot switch a
 * production process into development mode.
 */
const path = require('node:path');

module.exports = {
  apps: [
    {
      name: 'pt',
      cwd: path.join(__dirname, 'server'),
      script: 'dist/all.js',
      env: {
        NODE_ENV: 'production',
        LOG_PRETTY: 'false',
        SERVICE_NAME: 'all',
        // The Cloudflare tunnel points tracker.* at this port.
        WEB_PORT: '4173',
      },
      max_memory_restart: '800M',
      // Lets an in-flight price check or message finish before the process exits.
      kill_timeout: 30_000,
    },
  ],
};
