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
  action: '查看元数据',
  title: '元数据',
  reading: '正在读取…',

  storedTitle: '容器内保存',
  storedName: '文件名',
  storedType: '格式',
  storedSize: '原始大小',

  currentTitle: '当前读取',
  currentName: '文件名',
  currentSize: '明文大小',
  currentType: '格式',

  absent: '这个容器没有保存元数据',
  absentHint: '文件本身仍可正常解密和播放，只是没有内置的文件名、格式和大小副本。',

  mismatchTitle: '大小不一致',
  mismatchHint: '容器内记录 {stored} 字节，但当前读出 {actual} 字节。文件可能在传输中被截断。',

  noKey: '需要先输入密码才能读取元数据。',
}
