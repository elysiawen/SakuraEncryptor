/**
 * The local library: a folder on disk, unlocked with its own password.
 *
 * The verbs it shares with the cloud library live in `files`.
 */
export default {
  unlockTitle: '解锁本地库',
  unlockDesc: '本地文件用这套配置的密码加密，与云端配置无关。没有保存密码的配置，每次打开都需要输入。',
  passwordPlaceholder: '本地加密密码',
  verifying: '验证中…',
  unlock: '解锁',
  manageConfigs: '配置',

  openFileTitle: '打开加密文件',
  openFileDesc: '输入密码后可以查看这个文件的信息，再决定打开还是解密。',

  typeVideo: '视频',
  typeAudio: '音频',
  typeImage: '图片',
  typeOther: '其他文件',
  openAction: '打开',
  decryptAction: '解密',
  revealOutput: '打开存放目录',
  decryptQueued: '已加入解密队列…',
  decrypting: '正在解密 {percent}%',
  decryptedTo: '已解密到 {path}',

  noRoot: '未选择目录',
  lock: '锁定',

  rememberPassword: '记住密码（由系统钥匙串保存）',

  emptyRootTitle: '还没有本地配置',
  emptyRootDesc: '在配置页给一个本地目录建一条配置，就能在这里浏览、播放和解密它的文件。',
  emptyRootAction: '去配置页添加',
  readFailed: '无法读取目录',
  emptyDirDesc: '用加密工作台把文件加密到此处，它们就会出现在这里。',

  mkdirDesc: '名称默认加密成 token 写进目录；取消勾选则使用明文名称。',

  removeOne: '「{name}」将从磁盘删除，此操作不可撤销。',
  removeMany: '选中的 {count} 项将从磁盘删除，此操作不可撤销。',

  notFound: '该目录中没有找到 {file}',
  unlocked: '本地库已解锁',
  lockedToast: '本地库已锁定',
  decryptFailed: '该文件无法解密，请检查密码',
  unsupported: '暂不支持播放该类型的文件',

  nothingDownloadable: '选中的项目里没有可下载的加密文件',
}
