/** Strings that belong to no single page: dialogs, terse states, window chrome. */
export default {
  /** Native title of a player window when the file has no name to show. */
  playerWindow: 'Player',

  ok: 'OK',
  cancel: 'Cancel',
  save: 'Save',
  delete: 'Delete',
  edit: 'Edit',
  copy: 'Copy',
  close: 'Close',
  /** Closes a dialog that has no commit step of its own. */
  done: 'Done',
  retry: 'Retry',
  processing: 'Processing…',

  /** Form and queue words the workbench's two halves both use. */
  choose: 'Choose',
  pickFolder: 'Choose folder',
  clearFinished: 'Clear finished',
  outputDirPlaceholder: 'Choose an output folder',
  dropUnreadable: 'Could not read the dropped file paths',

  /** Queue row states the encrypt and decrypt panels both show. */
  statusQueued: 'Queued',
  statusDone: 'Done',
  statusCancelled: 'Cancelled',
  statusFailed: 'Failed',

  /** First segment of a breadcrumb trail, and the library's own root folder. */
  root: 'Root',

  /** Headline of the boot-failure screen. The body is the error itself. */
  bootFailed: 'Unable to start',
}
