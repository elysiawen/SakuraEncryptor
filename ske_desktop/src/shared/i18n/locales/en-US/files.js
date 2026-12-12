/**
 * File operations the cloud and local libraries both offer.
 *
 * These live outside `local` / `browse` on purpose: the two libraries show the
 * same verbs, and a verb defined twice is a verb that will drift apart the first
 * time one of them is reworded.
 */
export default {
  selectMode: 'Select',
  refresh: 'Refresh',
  selectAll: 'Select all',
  clearSelection: 'Clear selection',
  selectedCount: '{count} selected',

  /** How the listing is drawn; both libraries offer the same two views. */
  gridView: 'Grid view',
  listView: 'List view',
  grid: 'Grid',
  list: 'List',

  download: 'Download',
  downloadFolder: 'Download folder',
  downloadItems: 'Download {count} items',
  deleteCount: 'Delete {count} items',

  emptyDirTitle: 'This folder is empty',

  mkdirTitle: 'New folder',
  folderNamePlaceholder: 'Folder name',
  create: 'Create',
  encryptName: 'Encrypt the name',
  rename: 'Rename',
  renameFolder: 'Rename folder',
  renameDesc: 'Encrypted entries are re-encrypted under the new name; plain ones stay plain.',
  newNamePlaceholder: 'New name',
  move: 'Move to…',
  moveCount: 'Move {count} items',
  moveTitle: 'Move to folder',
  moveDesc: 'Pick the destination folder. Moving only changes the location; encrypted names and contents stay as they are.',
  moveUp: 'Up one level',
  moveEmpty: 'This folder has no subfolders',
  moveHere: 'Move here',
  moveSameFolder: 'Already in this folder',
  moveIntoItself: 'Cannot move a folder into itself',
  movedOne: 'Moved: {name}',
  movedMany: 'Moved {count} items',
  deleteTitle: 'Delete',

  copyLink: 'Copy playback link',
  externalPlayer: 'External player',
  linkCopied: 'Playback link copied; paste it into mpv / VLC. It expires when you copy another file or quit the app.',
  openedWith: 'Opened with {player}; keep the app running while it plays',

  queuedOne: 'Queued for download: {name}',
  queuedMany: 'Queued {count} files for download',
  queuedFolder: 'Queued folder {name}: {count} files',
  skippedLocked: '{count} encrypted files could not be decrypted and were skipped',
  created: 'Folder created: {name}',
  renamed: 'Renamed to: {name}',
  removedOne: 'Deleted: {name}',
  removedMany: 'Deleted {count} items',
  removeFailed: '{count} items could not be deleted: {error}',
}
