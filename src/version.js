// The app's version, shown under Help. VERSION follows the backup tags: at every backup set it to the new tag's date
// and letter (tag backup-2026-11-13i is version 2026.11.13i), in the same commit.
// BUILD stays empty here. The Windows installer build (windows-build/build.ps1) fills it in its own copy with the git
// commit it was built from and "Windows", so an installed app says exactly what it holds.
export const VERSION = '2026.12.24d';
export const BUILD = '';
export const versionText = () => 'Version ' + VERSION + (BUILD ? ' (' + BUILD + ')' : '');
