/** The workbench's decrypt half: containers in, plaintext out. */
export default {
  title: '解密',
  subtitle: '把 .ske 容器还原成明文，写到你选择的目录；容器在哪都行，只要密码正确。',

  outputDir: '解密到',
  password: '解密密码',
  passwordPlaceholder: '加密这个容器时用的密码',

  dropTitle: '拖放 .ske 文件或文件夹到这里',
  dropReady: '解密后写入上面选择的目录',
  dropIdle: '容器可以先放进来，填好目录和密码后点「开始解密」',
  pick: '选择 .ske 文件',

  queue: '解密队列',
  empty: '还没有解密任务。选择或拖入 .ske 文件，容器会用上面的密码解开，写进上面的目录。',
  waiting: '等待中',
  waitingHint: '填好目录和密码后点「开始解密」',
  start: '开始解密（{count}）',
  needOutputDir: '请先选择解密目录',
  needPassword: '请先填写解密密码',
  running: '解密中',

  coverExport: '导出封面',
  coverExportPick: '选择封面（{selected}/{total}）',
  coverExportTitle: '选择要导出封面的文件',
  coverExportHint: '这些容器带有封面。勾选的会一并写出为同名 .jpg，其余只解密视频。',
  coverExportHas: '有封面',
  coverExportNone: '无封面',
  coverExportAll: '全选',
  coverExportClear: '全不选',
  coverExportConfirm: '确定',
  coverExportEmpty: '没有可导出的封面',
}
