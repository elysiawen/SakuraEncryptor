/**
 * The cloud library. Verbs it shares with the local library live in `files`;
 * what is here is specific to talking to an AList / OpenList server.
 */
export default {
  otpTitle: 'Two-factor authentication',
  otpDesc: 'This account has two-factor authentication enabled; enter the code from your authenticator app.',
  otpPlaceholder: 'Authentication code',
  otpConfirm: 'Verify and connect',
  otpInvalid: 'That code is not valid; try again',

  noProfileTitle: 'No cloud profile selected',
  noProfileDesc: 'The cloud library reads encrypted folders through AList / OpenList. Add an account to browse and play inside the app; the password never leaves this machine.',
  noProfileAction: 'Go to profiles',

  starting: 'Starting the built-in server…',
  connecting: 'Connecting to {name}…',
  connectFailed: 'Cannot reach the cloud',
  enterOtp: 'Enter the code',

  uploadChipTitle: 'Upload progress',
  uploading: 'Uploading {count} · {percent}%',
  itemCount: '{count} items',
  upload: 'Upload',

  emptyDirDesc: 'Encrypted and plain files both show up here. Encrypted entries are marked, and their names and contents only appear once the right media password is entered.',
  encryptedBadge: 'Encrypted file',
  mkdirDesc: 'The name is stored as an encrypted token in the cloud tree; untick to use a plain name.',

  dropTitle: 'Release to upload to “{path}”',
  dropHint: 'Folders keep their structure; encrypts and uploads with your settings once confirmed',
  dragNoFiles: 'Nothing in that drop can be uploaded',
  dropSkipped: 'Skipped {count} unreadable or unsupported items',
  dropTruncated: 'Too many files: only the first {max} were kept',
  pickFailed: 'Could not open the file picker',
  uploadQueued: 'Queued {count} files for upload',
  uploadFailed: '{count} files failed to upload: {error}',
  uploadDone: 'Upload complete',

  /** The confirmation dialog shown before files leave the machine. */
  uploadTitle: 'Upload files',
  uploadTo: 'Will upload to “{folder}”',
  uploadEncrypt: 'Encrypt on the way (.ske containers)',
  uploadPlainHint: 'With this off the original files are uploaded, so the cloud folder holds plaintext.',
  uploadEncryptHint: 'Files are encrypted into containers on this machine first, so the cloud only ever sees ciphertext.',
  uploadAdding: 'Adding…',
  uploadCount: 'Upload {count} files',
  uploadMoreFiles: '{count} more files are not listed',
  uploadMoreBlocked: '{count} more videos are not listed',

  /** The streaming check that runs before a video is uploaded. */
  streamChecking: 'Checking whether these videos can stream…',
  streamCheckingProgress: 'Checking videos {done}/{total}…',
  streamSkipCheck: 'Skip check',
  streamTitle: '{count} videos cannot stream as they are',
  streamSummaryFatal: 'These will show a black frame or play silently.',
  streamSummaryDegraded: 'These play, but seeking will be slow.',
  streamSummaryMixed: '{fatal} will not play at all, {degraded} play but seek slowly.',
  streamReasonContainer: 'Container {container} is not supported',
  streamReasonVideo: 'Video codec {video} is not supported',
  streamReasonAudio: 'Audio codec {audio} is not supported (it would be silent)',
  streamReasonKeyframes: 'Keyframes are {gop}s apart, so seeking has to wait',
  streamReasonFragmented: 'Fragmented MP4: the browser cannot play it over HTTP (needs a re-mux)',
  streamReasonFaststart: 'Index is at the end, so startup waits a moment',
  streamReasonUnreadable: 'This file cannot be parsed',
  streamReasonNoVideo: 'No video stream',
  streamReasonOther: 'Not directly playable',
  streamTranscode: 'Transcode to a streamable MP4 before uploading',
  streamTranscodeHint: 'Transcodes {count} files, re-encoding only what the browser cannot read; the originals are never modified.',
  streamTranscodeOff: 'No transcode: the originals upload as they are and may not play properly in the browser.',
  streamUnfixable: '{count} more cannot be fixed by transcoding and will upload unchanged.',

  nothingDownloadable: 'None of the selected items can be downloaded',
  removeOne: '“{name}” will be deleted from the cloud. This cannot be undone.',
  removeMany: 'The {count} selected items will be deleted from the cloud. This cannot be undone.',

  tagLocked: 'Cannot decrypt',
  tagEncrypted: 'Encrypted',
  tagPlain: 'Plain',

  /** Clicking a file the viewer cannot open. */
  playLocked: 'This file cannot be decrypted; check the media password',
  playUnsupported: 'This kind of file cannot be played',
}
