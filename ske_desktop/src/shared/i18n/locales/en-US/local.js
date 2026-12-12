/**
 * The local library: a folder on disk, unlocked with its own password.
 *
 * The verbs it shares with the cloud library live in `files`.
 */
export default {
  unlockTitle: 'Unlock the local library',
  unlockDesc: 'Local files use the password of this config, unrelated to cloud profiles. A config without a saved password asks for it every time.',
  passwordPlaceholder: 'Local encryption password',
  verifying: 'Verifying…',
  unlock: 'Unlock',
  manageConfigs: 'Configs',

  openFileTitle: 'Open encrypted file',
  openFileDesc: 'Enter its password to see what the file holds, then choose whether to open or decrypt it.',

  typeVideo: 'Video',
  typeAudio: 'Audio',
  typeImage: 'Image',
  typeOther: 'Other file',
  openAction: 'Open',
  decryptAction: 'Decrypt',
  revealOutput: 'Show in folder',
  decryptQueued: 'Queued for decryption…',
  decrypting: 'Decrypting {percent}%',
  decryptedTo: 'Decrypted to {path}',

  noRoot: 'No folder chosen',
  lock: 'Lock',

  rememberPassword: 'Remember password (saved in the OS keychain)',

  emptyRootTitle: 'No local configs yet',
  emptyRootDesc: 'Create a config for a local folder on the profiles page, then browse, play and decrypt its files here.',
  emptyRootAction: 'Add on the profiles page',
  readFailed: 'Could not read the folder',
  emptyDirDesc: 'Encrypt files into it with the workbench and they show up here.',

  mkdirDesc: 'The name is written as an encrypted token by default; untick to use a plain name.',

  removeOne: '“{name}” will be deleted from disk. This cannot be undone.',
  removeMany: 'The {count} selected items will be deleted from disk. This cannot be undone.',

  notFound: 'Could not find {file} in this folder',
  unlocked: 'Local library unlocked',
  lockedToast: 'Local library locked',
  decryptFailed: 'This file cannot be decrypted; check the password',
  unsupported: 'This file type cannot be played yet',

  nothingDownloadable: 'None of the selected items is a downloadable encrypted file',
}
