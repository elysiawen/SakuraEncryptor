/** The workbench's decrypt half: containers in, plaintext out. */
export default {
  title: 'Decrypt',
  subtitle: 'Turn a .ske container back into plaintext in the folder you pick; the container can come from anywhere as long as the password is right.',

  outputDir: 'Decrypt to',
  password: 'Decryption password',
  passwordPlaceholder: 'The password this container was encrypted with',

  dropTitle: 'Drop .ske files or folders here',
  dropReady: 'Decrypted files go into the folder above',
  dropIdle: 'Containers can go in first; press Start once the folder and password are set',
  pick: 'Choose .ske files',

  queue: 'Decrypt queue',
  empty: 'Nothing to decrypt yet. Choose or drop .ske files and they are decrypted with the password above into that folder.',
  waiting: 'Waiting',
  waitingHint: 'Fill in the folder and password, then press Start',
  start: 'Start decrypting ({count})',
  needOutputDir: 'Choose a folder to decrypt into first',
  needPassword: 'Enter the decryption password first',
  running: 'Decrypting',

  coverExport: 'Export cover',
  coverExportPick: 'Covers ({selected}/{total})',
  coverExportTitle: 'Choose which covers to export',
  coverExportHint: 'These containers carry a cover. Checked ones are written next to the video as a .jpg; the rest are decrypted on their own.',
  coverExportHas: 'Has cover',
  coverExportNone: 'No cover',
  coverExportAll: 'Select all',
  coverExportClear: 'Select none',
  coverExportConfirm: 'OK',
  coverExportEmpty: 'No covers to export',
}
