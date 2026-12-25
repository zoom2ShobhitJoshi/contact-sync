const {execFileSync} = require('node:child_process');
const path = require('node:path');

/**
 * Packaging changes the app bundle, which breaks Electron's own signature, and
 * Apple Silicon Macs report such apps as "damaged". Without an Apple Developer
 * certificate, an ad-hoc signature at least makes the bundle valid again.
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') {
    return;
  }
  const app = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
  );
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], {stdio: 'inherit'});
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], {stdio: 'inherit'});
};
