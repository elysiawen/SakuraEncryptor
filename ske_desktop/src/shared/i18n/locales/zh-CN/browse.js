/**
 * The cloud library. Verbs it shares with the local library live in `files`;
 * what is here is specific to talking to an AList / OpenList server.
 */
export default {
  otpTitle: '两步验证',
  otpDesc: '该账号已开启两步验证，请输入身份验证器中的动态验证码。',
  otpPlaceholder: '动态验证码',
  otpConfirm: '验证并连接',
  otpInvalid: '验证码无效，请重试',

  noProfileTitle: '尚未选择云端配置',
  noProfileDesc: '云端库通过 AList / OpenList 读取加密目录。添加一套账号后即可在应用内浏览并直接播放，密码不会离开本机。',
  noProfileAction: '前往配置',

  starting: '正在启动内置服务器…',
  connecting: '正在连接 {name}…',
  connectFailed: '无法连接云端',
  enterOtp: '输入验证码',

  uploadChipTitle: '上传进度',
  uploading: '上传中 {count} 个 · {percent}%',
  itemCount: '{count} 项',
  upload: '上传',

  emptyDirDesc: '加密文件与普通文件都会出现在这里。加密条目会标注出来，只有输入正确的媒体密码才能显示文件名与内容。',
  encryptedBadge: '加密文件',
  mkdirDesc: '名称会被加密成 token 存进云端目录树；取消勾选则使用明文名称。',

  dropTitle: '松开以上传到「{path}」',
  dropHint: '文件夹会保留原有目录结构，确认后按你的设置加密上传',
  dragNoFiles: '拖入的内容里没有可上传的文件',
  dropSkipped: '已跳过 {count} 个无法读取或不受支持的项目',
  dropTruncated: '文件太多，只保留了前 {max} 个，其余未加入',
  pickFailed: '无法打开文件选择器',
  uploadQueued: '已加入上传队列：{count} 个文件',
  uploadFailed: '{count} 个文件上传失败：{error}',
  uploadDone: '上传完成',

  /** The confirmation dialog shown before files leave the machine. */
  uploadTitle: '上传文件',
  uploadTo: '将上传到「{folder}」',
  uploadEncrypt: '加密上传（生成 .ske 容器）',
  uploadEncryptHint: '文件先在本机加密成容器再上传，云端只见到密文。',
  uploadPlainHint: '关闭后上传原始文件，云端目录里会存明文。',
  uploadAdding: '加入中…',
  uploadCount: '上传 {count} 个文件',
  uploadMoreFiles: '还有 {count} 个文件未列出',
  uploadMoreBlocked: '还有 {count} 个视频未列出',

  /** The streaming check that runs before a video is uploaded. */
  streamChecking: '正在检查这些视频能否直接在线播放…',
  streamCheckingProgress: '正在检查视频 {done}/{total}…',
  streamSkipCheck: '跳过检查',
  streamTitle: '{count} 个视频不能直接在线播放',
  streamSummaryFatal: '这些文件在播放页会黑屏或没有声音。',
  streamSummaryDegraded: '这些文件能播放，但拖动进度条会很慢。',
  streamSummaryMixed: '{fatal} 个完全无法播放，{degraded} 个能播放但拖动进度条很慢。',
  streamReasonContainer: '容器格式 {container} 不支持',
  streamReasonVideo: '视频编码 {video} 不支持',
  streamReasonAudio: '音频编码 {audio} 不支持（会没有声音）',
  streamReasonKeyframes: '关键帧间隔 {gop} 秒太长，拖动进度条要等很久',
  streamReasonFragmented: '分片 MP4，浏览器无法在线播放（需要重封装）',
  streamReasonFaststart: '索引在末尾，起播要等一下',
  streamReasonUnreadable: '无法解析这个文件',
  streamReasonNoVideo: '没有视频流',
  streamReasonOther: '不支持直接播放',
  streamTranscode: '上传前转码为可流式播放的 MP4',
  streamTranscodeHint: '将转码 {count} 个文件，只重编码浏览器读不了的部分；原文件不会被修改。',
  streamTranscodeOff: '不转码：直接上传原文件，这些视频在播放页可能无法正常播放。',
  streamUnfixable: '另有 {count} 个文件无法通过转码修复，只能按原样上传。',

  nothingDownloadable: '选中的项目里没有可下载的文件',
  removeOne: '「{name}」将从云端删除，此操作不可撤销。',
  removeMany: '选中的 {count} 项将从云端删除，此操作不可撤销。',

  tagLocked: '无法解密',
  tagEncrypted: '加密',
  tagPlain: '未加密',

  /** Clicking a file the viewer cannot open. */
  playLocked: '该文件无法解密，请检查媒体加密密码',
  playUnsupported: '暂不支持播放该类型的文件',
}
