/**
 * The one thing the renderer needs to know about the desktop shell: which
 * loopback port the MovieBox proxy is listening on.
 *
 * The port is chosen at runtime (a free one), so it cannot be baked into the
 * web bundle. The main process passes it as an argument and this exposes it as
 * `window.pingoDesktop.movieboxPort`.
 */
const { contextBridge } = require('electron');

const arg = process.argv.find((value) => value.startsWith('--pingo-moviebox-port='));
const port = arg ? Number(arg.split('=')[1]) : 0;

const versionArg = process.argv.find((value) => value.startsWith('--pingo-version='));

contextBridge.exposeInMainWorld('pingoDesktop', {
  // The installed app's version, so the site can ask an old install to update (DesktopUpdateNotice).
  version: versionArg ? versionArg.split('=')[1] : '',
  movieboxPort: Number.isFinite(port) ? port : 0,
});
