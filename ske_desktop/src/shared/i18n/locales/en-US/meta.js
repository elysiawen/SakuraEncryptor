/**
 * The "what does this container say about itself?" panel.
 *
 * Separate from `files` because these strings describe the *stored* metadata,
 * not a file operation, and they are the only place the difference between the
 * name on disk and the name inside the container is explained to the user.
 *
 * The two sections are named for their source, not their content: "stored" is
 * what the container holds, "current" is what this client derived. The words
 * matter more than the layout, because the interesting case is when they differ.
 */
export default {
  action: 'View metadata',
  title: 'Metadata',
  reading: 'Reading…',

  storedTitle: 'Stored in the container',
  storedName: 'File name',
  storedType: 'Type',
  storedSize: 'Original size',

  currentTitle: 'Read from the file now',
  currentName: 'File name',
  currentSize: 'Plaintext size',
  currentType: 'Type',

  absent: 'This container carries no metadata',
  absentHint:
    'The file still decrypts and plays normally; it just has no built-in copy of its name, type, or size.',

  mismatchTitle: 'Size does not match',
  mismatchHint:
    'The container records {stored} bytes but {actual} bytes were read. The file may have been truncated in transit.',

  noKey: 'Enter the password first to read the metadata.',
}
