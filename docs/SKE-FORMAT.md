# SKE 容器格式规范（版本 001）

`.ske` 是 Sakura Encryptor 的加密容器格式，被多个实现共享，必须**逐字节兼容**：

| 端 | 权威实现 | 角色 |
| --- | --- | --- |
| CLI（Python） | `ske_cli/crypto.py` | 规范基准，生成跨端测试向量 |
| 桌面端（Electron） | `ske_desktop/src/main/ske-format.js`（读）、复用 Web 的写入器 | 本地加密工作台 + 播放 |
| Web（Service Worker） | `ske_web/public/sw-decrypt.js`（读）、`ske_web/src/composables/useCrypto.js`（写） | 流式只读播放 + 浏览器内加密 |
| Android（Kotlin） | `ske_android/app/src/main/java/com/sakura/encryptor/core/crypto/` | 流式播放 + 本地加解密 |

> 修改任何常量前，请先读完 [§14 修改格式的检查清单](#14-修改格式的检查清单)。

---

## 1. 总览

```
┌──────────────────────────────────────────────────────────┐
│ Header        55 B   MAGIC(8) VERSION(3) SALT(16)        │
│                      MASTER_IV(12) SHMAC(16)             │
├──────────────────────────────────────────────────────────┤
│ Options       22 B   KEY_CHECK(16) ITERATIONS(5) FLAGS(1)│
├──────────────────────────────────────────────────────────┤
│ Envelope      22 + N B（总是存在）                        │
│                     "SKETH" THUMB_NONCE(12) LEN(5) CT(N) │
├──────────────────────────────────────────────────────────┤
│ Metadata      21 + M B（**可选**，缺失时这 21 字节不存在）│
│                     "SKEM" META_NONCE(12) LEN(5) CT(M)   │
├──────────────────────────────────────────────────────────┤
│ Body          N 块，每块 AES-256-GCM(明文块) || TAG(16)  │
│                      除最后一块外，明文块恒为 1 MiB      │
└──────────────────────────────────────────────────────────┘
```

设计目标：

- **随机访问**：头部自带 `SALT` 与 `MASTER_IV`，任何偏移的块都能独立解密，因此播放器拖动进度条只需拉取所覆盖的块。
- **零知识**：密码不落盘，仅内存中存在派生的 256 位密钥。
- **自校验**：每块带独立 GCM 标签；全文件解密额外校验 keyed 的 `SHMAC`；`KEY_CHECK` 让"密码错了"在读第一块之前就能判定。
- **可选元数据**：容器内可以存一份原始文件名（见 §8A），也可以完全不存。**两种容器都能被所有客户端正常打开**，读端靠 `SKEM` 魔数区分，不需要版本号或标志位。

---

## 2. 字节布局

### 2.1 Header（固定 55 字节）

| 偏移 | 长度 | 字段 | 说明 |
| --- | --- | --- | --- |
| 0 | 8 | `MAGIC` | ASCII `SakuraEK` |
| 8 | 3 | `VERSION` | ASCII `001` |
| 11 | 16 | `SALT` | 文件级随机盐（PBKDF2 输入） |
| 27 | 12 | `MASTER_IV` | 块 nonce 的基值 |
| 39 | 16 | `SHMAC` | `HMAC-SHA256(key, prefix‖options‖envelope‖body)[:16]` |

`HEADER_SIZE = 8 + 3 + 16 + 12 + 16 = 55`，其中 `[0,39)` 是"定义密钥的前缀"（`AAD_PREFIX_SIZE = 39`）。

### 2.2 Options（固定 22 字节，紧跟头部）

| 偏移 | 长度 | 字段 | 说明 |
| --- | --- | --- | --- |
| 55 | 16 | `KEY_CHECK` | `HMAC-SHA256(key, "ske-keycheck")[:16]`，常量时间比较 |
| 71 | 5 | `KDF_ITERATIONS` | 大端 uint40，写端写入本次使用的 PBKDF2 迭代数 |
| 76 | 1 | `FLAGS` | 保留位，必须为 0 |

`OPTIONS_SIZE = 16 + 5 + 1 = 22`。

- `KEY_CHECK` 让读端在派生密钥后立刻判断密码是否正确，无需读任何块或预览。
- `KDF_ITERATIONS` 必须落在 `1 ..= 2 000 000`，否则读端拒绝，防止恶意文件拖死 CPU。
- 任何非 0 的保留位同样被拒绝（`Unsupported .ske options`）。

### 2.3 Thumbnail envelope（总是存在，位于 options 与正文之间）

| 绝对偏移 | 长度 | 字段 | 说明 |
| --- | --- | --- | --- |
| 77 | 5 | `THUMB_MAGIC` | ASCII `SKETH` |
| 82 | 12 | `THUMB_NONCE` | 信封独立 nonce，随机 |
| 94 | 5 | `THUMB_LEN` | 大端 uint40，**含 16 字节 GCM 标签**的密文长度 |
| 99 | `THUMB_LEN` | `THUMB_CT` | 加密后的 JPEG 预览 |

`THUMB_MAGIC_SIZE = 5`、`THUMB_LEN_SIZE = 5`，`THUMB_ENVELOPE_SIZE = 5 + 12 + 5 = 22`，`PROBE_SIZE = 55 + 22 + 22 = 99`。

- 信封**总是**写入，即使是空文件；`THUMB_LEN == 0` 表示该文件没有预览（写端无法生成预览时就是这种形态）。
- 信封本身**总是**存在，但正文起点**不一定**是 `99 + THUMB_LEN`：如果后面还跟着元数据块（§2.4），起点要再顺延 `21 + META_LEN`。不存在"正文紧跟 options"的布局。
- `THUMB_NONCE` 在 `THUMB_LEN == 0` 时仍存在（随机填充），读端应忽略。

### 2.4 Metadata envelope（**可选**，位于信封与正文之间）

| 相对偏移 | 长度 | 字段 | 说明 |
| --- | --- | --- | --- |
| `99 + THUMB_LEN` | 4 | `META_MAGIC` | ASCII `SKEM` |
| +4 | 12 | `META_NONCE` | 元数据块独立 nonce，随机 |
| +16 | 5 | `META_LEN` | 大端 uint40，**含 16 字节 GCM 标签**的密文长度 |
| +21 | `META_LEN` | `META_CT` | 加密后的 JSON |

`META_MAGIC_SIZE = 4`、`META_ENVELOPE_SIZE = 4 + 12 + 5 = 21`。

**这是整个格式里唯一可选的块。** 是否存在的判定方式：

```
读取 [99 + THUMB_LEN, 99 + THUMB_LEN + 4)
  等于 "SKEM" → 存在元数据块，正文起点 = 99 + THUMB_LEN + 21 + META_LEN
  不等于       → 不存在，正文起点 = 99 + THUMB_LEN
```

要点：

- **没有元数据时一个字节都不写**，而不是写一个 `META_LEN = 0` 的空块。因此"无元数据"的容器与引入该块之前的容器**逐字节同构**，`PROBE_SIZE` 仍是 99。
- 判定必须靠魔数探测，**不能**靠 `FLAGS` 位或版本号：`FLAGS` 非 0 会被读端直接拒绝（见 §2.2），而版本号保持不变正是为了不破坏兼容性。
- `META_LEN` 是**攻击者可控**的字段。读端必须在分配内存之前校验上限 `META_MAX_SIZE = 64 KiB`，否则恶意容器可以让 `read(META_LEN)` 请求数 GB 并拖垮进程。
- `META_LEN == 0` 视为"无元数据"；`META_LEN > 64 KiB` 视为损坏并报错。
- 因为块在正文之前，它的长度会**平移正文起点**。读端算错就会每块错位，解密出乱码——这是引入该块最危险的失败模式。

### 2.5 Body

```
block i = GCM_CT(明文块 i) || GCM_TAG(16)
```

- 明文块大小恒为 `CHUNK_SIZE = 1 MiB = 1 048 576`，最后一块为剩余字节（可能为 0 字节，即空文件没有任何块）。
- 密文块大小恒为 `ENC_BLOCK_SIZE = CHUNK_SIZE + 16 = 1 048 592`，最后一块可能更短。
- 空文件：只有头部 + options + 信封（共 99 字节），没有正文块。
- 空文件**带元数据**时：99 + 21 + `META_LEN`，仍没有正文块。

---

## 3. 常量表

| 名称 | 值 | 说明 |
| --- | --- | --- |
| `MAGIC` | `SakuraEK` | 8 字节 ASCII |
| `VERSION`（写端） | `001` | 各端写出且唯一接受的版本 |
| `THUMB_MAGIC` | `SKETH` | 5 字节 ASCII |
| `SALT_SIZE` | 16 | |
| `IV_SIZE` | 12 | |
| `TAG_SIZE` | 16 | AES-GCM 标签（128 bit） |
| `SHMAC_SIZE` | 16 | 截断的 HMAC-SHA256 |
| `KEY_CHECK_SIZE` | 16 | |
| `KDF_ITERATIONS_SIZE` | 5 | 大端 uint40 |
| `OPTIONS_FLAGS_SIZE` | 1 | 必须为 0 |
| `OPTIONS_SIZE` | 22 | `16 + 5 + 1` |
| `HEADER_SIZE` | 55 | `8 + 3 + 16 + 12 + 16` |
| `AAD_PREFIX_SIZE` | 39 | `HEADER_SIZE - SHMAC_SIZE` |
| `AAD_SIZE` | 61 | `39 + 22`，正文块的 AAD 长度 |
| `THUMB_MAGIC_SIZE` | 5 | `SKETH` 的字节长度 |
| `THUMB_LEN_SIZE` | 5 | 大端 uint40 |
| `THUMB_ENVELOPE_SIZE` | 22 | `5 + 12 + 5` |
| `META_MAGIC` | `SKEM` | **4 字节** ASCII（不是 5，别照抄 `SKETH`） |
| `META_MAGIC_SIZE` | 4 | `SKEM` 的字节长度 |
| `META_NONCE_SIZE` | 12 | |
| `META_LEN_SIZE` | 5 | 大端 uint40 |
| `META_ENVELOPE_SIZE` | 21 | `4 + 12 + 5` |
| `META_MAX_SIZE` | 65 536 | `META_LEN` 上限，分配前校验 |
| `PROBE_SIZE` | 99 | 一次读取即可定位**预览**信封与正文起点（不含元数据块） |
| `CHUNK_SIZE` | 1 MiB | 明文块 |
| `ENC_BLOCK_SIZE` | 1 MiB + 16 | 密文块 |
| `KDF_ITERATIONS` | 100 000 | 写端当前使用的 PBKDF2 迭代数 |
| `MAX_KDF_ITERATIONS` | 2 000 000 | 读端接受上限 |
| `KEY_BITS` | 256 | |
| `NAME_SALT` | `skenamesalt-00-s` | 文件名密钥的固定盐（ASCII，16 B） |
| `NAME_IV_SEED` | `ske-name-iv` | 推导文件名固定 IV 的 HMAC 输入 |
| 文件后缀 | `.ske` | 加密后的文件名 = token + `.ske` |

---

## 4. 密钥派生

```
key = PBKDF2-HMAC-SHA256(password = UTF-8(密码), salt = SALT, iterations = KDF_ITERATIONS(文件内记录), dkLen = 32)
```

- 密码按 **UTF-8** 编码（含中文、emoji），各端必须一致。
- `SALT` 每个文件随机生成（16 字节），因此相同密码 + 相同明文 → 不同密文。
- 文件密钥的迭代数**来自文件本身**（options 块），这样以后提高成本不会让旧容器失效。
- 文件名使用**另一把**密钥（见 §10），盐为常量，没有地方存 per-file 参数，因此固定用 `100 000`。
- 应用锁凭据同样固定用 `100 000`，与文件格式解耦。

---

## 5. AAD 规则

AAD 参与 GCM 认证、不随密文存储，有三种情形：

| 对象 | AAD |
| --- | --- |
| 正文块 | `bytes[0:39] ‖ bytes[55:77]`，即 `MAGIC‖VERSION‖SALT‖MASTER_IV` 加上 options 块 |
| 预览信封（`THUMB_LEN > 0`） | 正文 AAD `‖ "SKETH" ‖ BE40(THUMB_LEN)` |
| 元数据块（存在时） | 正文 AAD `‖ "SKEM" ‖ BE40(META_LEN)` |

要点：

- 正文 AAD **不含** `SHMAC`，也不含信封内容。这样写端可以最后回填 `SHMAC`（见 §7），而不必重算正文。
- options 被绑定进 AAD，因此 `KDF_ITERATIONS` 与 `KEY_CHECK` 都不能被掉包；否则派生出的密钥会不同，正文直接认证失败。
- 信封 AAD 把 `THUMB_LEN` 绑定进去，避免"改长度后切片错位"却不被察觉；写端计算时用的是**密文长度**（明文长度 + 16）。
- 元数据块的 AAD 同样绑定 `META_LEN`，理由相同。两者前缀相同但**魔数不同**，因此同一把密钥下的预览与元数据不能互相冒充。
- AAD 是无条件的：没有"无 AAD"的容器形态，读端不需要分支判断。
- 注意 AAD 不是文件上的连续区间：`SHMAC(16 B)` 夹在前缀与 options 之间，读端必须**拼接**两段，不能直接 `slice(0, 61)`。

---

## 6. 分块 nonce 与随机访问

### 6.1 nonce 推导

```
nonce(i) = MASTER_IV XOR BE12(i)      // 逐字节异或，i 为大端、左侧补零的 12 字节
```

即 `BE12(i)` 的低 8 字节是块号，高 4 字节为 0。块号从 0 开始、按文件顺序递增，每个文件的 `MASTER_IV` 随机，因此 nonce 全局不重复。

参考向量（`MASTER_IV = 00112233445566778899aabb`）：

| i | nonce |
| --- | --- |
| 0 | `00112233445566778899aabb` |
| 1 | `00112233445566778899aaba` |
| 255 | `00112233445566778899aa44` |
| 256 | `00112233445566778899abbb` |
| 1 000 000 | `00112233445566778896e8fb` |

### 6.2 随机读取任意区间

设容器总长为 `S`，`bodyOffset` 为正文起点：

```
bodyOffset = 99 + THUMB_LEN + (有元数据块 ? 21 + META_LEN : 0)
```

最小为 99（无预览、无元数据）。判断有无元数据块见 §2.4——**不能**用 `99 + THUMB_LEN` 直接当正文起点，那会在带元数据的容器上错位。

```
blocks     = max(0, ceil((S - bodyOffset) / ENC_BLOCK_SIZE))
plainSize  = (S - bodyOffset) - 16 * blocks
```

要读取明文字节 `[start, end]`：

```
first = start / CHUNK_SIZE
last  = end   / CHUNK_SIZE
对 i in [first, last]:
    密文区间 = [bodyOffset + i * ENC_BLOCK_SIZE,
                min(bodyOffset + i * ENC_BLOCK_SIZE + ENC_BLOCK_SIZE, S)]
    明文     = GCM_DECRYPT(key, nonce(i), 密文区间, aad)
    plainOffset = i * CHUNK_SIZE
```

块之间彼此独立，可按任意顺序解密（Android 的 `SkeBlockDecryptor`、Web 的 `batchFetchBlocks` 都依赖这一点）。

---

## 7. 完整性标签 SHMAC

```
SHMAC = HMAC-SHA256(key, bytes[0:39] ‖ options ‖ envelope ‖ [meta_block] ‖ 全部密文块)[:16]
```

- 输入覆盖"定义密钥的前缀 + options + 整个信封（含预览密文）+ 元数据块（存在时）+ 正文所有密文块"，顺序与磁盘一致。
- 使用 HMAC（而不是裸 SHA-256），因此存储服务端即使能改写密文，也无法重算标签。
- 写端因此先写 55 字节零占位 + options + 信封（+ 元数据块），流式写正文并同步喂给 MAC，最后 `seek(0)` 回填前缀与 `SHMAC`。
- **无元数据时这一项为空字节串**，`mac.update(b"")` 不改变状态，因此同一份代码同时处理两种布局，读端无需分支。
- 空文件的 MAC 输入非空（前缀 + options + 空信封），写端照常计算。

**校验强度差异（有意为之）：**

| 路径 | 是否校验 `SHMAC` |
| --- | --- |
| CLI 全文件解密 | 是（`hmac.compare_digest`） |
| Android 全文件解密 `SkeFileCipher.decryptFile` | 是（常量时间比较） |
| Android 流式播放 `SkeBlockDecryptor` | 否 —— 校验它要读完整文件，与随机访问矛盾 |
| Web Service Worker | 否 —— 同上 |

因此"能播放"只证明**用到的那些块**未被篡改且密码正确；整文件完整性需要下载后走全量解密。

---

## 8. 预览信封

### 8.1 加密

```python
thumb_aad = header_prefix + options + b"SKETH" + encode_thumb_length(len(thumb_ct))
thumb_ct  = AESGCM(key).encrypt(thumb_nonce, thumb_plaintext, thumb_aad)   # 自带 16 B 标签
```

`header_prefix` 是 39 字节的 `MAGIC‖VERSION‖SALT‖MASTER_IV`，`options` 是 22 字节 options 块。

### 8.2 解密（只读 99 + N 字节）

1. range 读取 `[0, 99)`；
2. 校验 `bytes[0:8] == "SakuraEK"`、`bytes[8:11] == "001"`，否则本路径直接放弃；
3. 校验 `bytes[77:82] == "SKETH"`，否则视为信封损坏；
4. 解析 `THUMB_LEN = BE40(bytes[94:99])`；为 0 则返回"无预览"；
5. range 读取 `[99, 99 + THUMB_LEN)`；
6. 用 §5 的信封 AAD 解密，输出 JPEG 字节。

一次预览请求的总流量是 `99 + THUMB_LEN`（通常 ≈ 40 KB），而不是解码所需的 1 MiB 首块。密码错误时表现为 `KEY_CHECK` 或标签校验失败，上层通常降级为"无预览"而不是报错（见 `EnvelopeReader.read`）。

### 8.3 信封损坏的处理

- 信封 magic 不匹配 → `InvalidSkeFileException("Corrupted thumbnail envelope")`（Android）/ `Corrupted .ske thumbnail envelope`（Web）；
- 容器长度小于 `bodyOffset` → 同上；
- 预览解密失败 → `SkeDecryptionException`（全文件解密路径**不受影响**，预览失败不阻塞正文）。

---

## 8A. 元数据块（可选）

### 8A.1 它解决什么问题

原始文件名在容器里存了**两份**：

| 副本 | 位置 | 强度 |
| --- | --- | --- |
| 文件名 | 容器自身的文件名（`token + ".ske"`，见 §10） | **脆弱**：会被文件系统截断、被网盘改写、被手工改名彻底破坏 |
| 元数据块 | 容器内部，加密 | 随容器一起走，不受文件名操作影响 |

因此元数据块是**备用副本**。文件名损坏时，它是唯一还能还原原始名字的地方。

### 8A.2 读取优先级

**先读文件名，坏了才读元数据块。**

```
1. token = 文件名去掉 ".ske"（或去掉最后一个扩展名）
2. name  = decrypt_name(token, name_key)
   成功且非空 → 返回 name                    ← 绝大多数情况走这里
3. name  = read_meta(容器, 密码)["name"]
   成功且非空 → 返回 name                    ← 文件名损坏时的回退
4. 两者都失败 → 报错（不要猜名字）
```

为什么文件名优先：

- 它是用户**看得见**的那份，也是通常完好的那份；没被改过名的容器根本不需要读元数据块。
- 反过来（元数据优先）会让"文件名看起来正常、实际来自旧容器内部"这种不一致更容易出现。

**两者都失败时必须报错，不能兜底成一个猜测的名字**——一个名字错误的文件，比一个明确报错的文件更难发现。

### 8A.3 内容与编码

明文是一段 UTF-8 JSON 对象。写端默认放三个字段：

```json
{"mime":"video/x-matroska","name":"我的电影 第一季.mkv","size":3189}
```

三个字段对应三样被文件名承载的东西，每一样都会随文件名一起损坏：

| 字段 | 类型 | 缺失时读端怎么办 |
| --- | --- | --- |
| `name` | string | 只能靠文件名；文件名坏了就报错 |
| `mime` | string | 从文件名猜；名字坏了就退化成 `application/octet-stream` |
| `size` | number | 从容器几何算出（`bodyOffset` 与块数），永远可算 |

`size` 是**明文长度**，不是容器长度——容器比它多出头部、预览和每块一个 GCM tag。

`mime` 缺失是三者中后果最重的：播放器按类型选解码路径，猜错就播不出来。所以读端在**类型推导失败时回退到块内的 `mime`**（`MediaSession.init` 里做，因为 HTTP 层第一次请求就要用它）。

- 键按字典序排序、无空格，保证同样的内容序列化成同样的字节（`sort_keys=True` / `separators=(",", ":")` / 手写排序）。
- 允许额外字段，读端按 dict 处理，未知字段**展示但不解释**。
- 体积上限 `META_MAX_SIZE = 64 KiB`，正常只有几十到几百字节。

### 8A.4 加密与解密

```python
meta_aad = header_prefix + options + b"SKEM" + BE40(len(meta_ct))
meta_ct  = AESGCM(key).encrypt(meta_nonce, meta_body, meta_aad)
```

解密是同一套参数反过来。**没有密码读不到任何内容**，密文里也搜不到明文文件名。

一个仍然会泄露的信息是**长度**：块大小 = 文件名长度 + 固定开销。这与既有设计一致——文件名 token 本身也已经暴露了文件名长度，所以引入元数据块并没有增加新的泄露面。

### 8A.5 写入规则

| 情况 | 写入内容 |
| --- | --- |
| 有名字 | `SKEM` + nonce + LEN + CT（`LEN = len(明文) + 16`） |
| 没有元数据 | **一个字节都不写** |

关键：无元数据时**不写空块**。这样"无元数据"的容器与引入该块之前的容器逐字节同构，正文起点仍是 `99 + THUMB_LEN`。

**各端的默认行为都是"写"**：不指定内容时，写端存入源文件的名字。要显式产出一个没有元数据块的容器（只有格式测试需要），各端的写法是：

| 端 | 默认 | 显式关闭 |
| --- | --- | --- |
| Python | `encrypt_file(src, dst, pw)` 存 `src.name` | `store_name=False` |
| 桌面端 | `encryptFile({src, dst, password})` 存 basename | `meta: null` |
| Web | `encryptFileContent(file, password)` 存 `file.name` | 无开关（浏览器加密总要名字） |
| Android | `encryptFile(src, dst, pw)` 不自动存 | 调用方传 `meta = null`；`CryptoTaskRunner` 始终传名字 |

之所以让默认变成"写"：漏传参数导致的后果是"这个容器没有名字备份"，而这个问题只有在文件名损坏时才会暴露，几乎不可能被及时发现。默认写则相反，多出来的 60~100 字节是可见的。

### 8A.6 读端必须做的两件事

**1. 用魔数探测，不要用标志位**

```
at = 99 + THUMB_LEN
读取 [at, at+4)
  == "SKEM" → 有块，正文起点 = at + 21 + META_LEN
  != "SKEM" → 无块，正文起点 = at（那 4 字节是正文密文，必须回退文件指针）
```

不能用 `FLAGS` 标记：`FLAGS` 非 0 会被现有读端**直接拒绝整个文件**（§2.2）。也不能靠版本号：版本号刻意没动，正是为了让新客户端仍能读旧容器。

**2. 在分配内存前校验 `META_LEN`**

`META_LEN` 是攻击者可控字段。直接 `read(META_LEN)` 会让一个精心构造的容器请求数 GB 内存并拖垮进程（Python 侧实测会抛 `MemoryError`）。必须先判 `META_LEN <= META_MAX_SIZE`，超限即报错。

### 8A.7 损坏时的行为

| 情况 | 行为 |
| --- | --- |
| 无 `SKEM` 魔数 | 正常，视为无元数据 |
| `META_LEN == 0` | 正常，视为无元数据 |
| `META_LEN > 64 KiB` | 报错（`Metadata block too large`） |
| 块被截断 | 报错（`Truncated metadata block`） |
| 解密失败（密码错/被篡改） | 报错，**不静默返回空** |
| 解密成功但 JSON 非法 | 视为无元数据（名字还有另一份副本） |

"解密失败要报错"是刻意的：静默返回空会让"密码错了"和"这个容器本来就没有元数据"表现完全一样，无法排查。

### 8A.8 路径安全

元数据里的 `name` 落盘前**只取最后一个路径分量**（`Path(stored).name` / `File(it).name`）。恶意容器可以存 `../../etc/passwd`，不处理就会写到输出目录之外。

### 8A.9 兼容性

| 容器 | 新客户端 | 说明 |
| --- | --- | --- |
| 旧（无元数据块） | ✅ 正常打开 | 探测不到 `SKEM`，回退到文件名 |
| 新（无元数据） | ✅ 正常打开 | 与旧容器逐字节同构 |
| 新（有元数据） | ✅ 正常打开 | 正文起点顺延 `21 + META_LEN` |

**有没有元数据块都能打开文件**，这一点由各端的 `test_name_meta.py` / `verify-metadata.mjs` / `NameMetaTest.kt` 覆盖。

### 8A.10 用户可见的读取入口

元数据不是只在「文件名坏了」时才用到的东西：用户想确认一个容器里到底存了什么名字，也得能直接看。桌面端和 Web 端因此各有两个入口，读的是同一份数据。

| 入口 | 位置 | 说明 |
| --- | --- | --- |
| 播放器按钮 | 窗口顶栏 / 播放页顶栏 | 会话已开，直接读，不重开会话 |
| 右键菜单 | 文件列表 | 为读一次而临时开会话，读完立即关闭 |

**两个入口都必须能回答「没有」**。容器没有元数据块时，面板要明说「这个容器没有保存元数据」，并补一句「文件仍可正常解密和播放」——因为这是事实，而且用户无法对它采取任何行动。把「没有」渲染成错误，会让人以为文件坏了。

**Web 端有三个容易踩的坑**：

1. **Service Worker 必须能算出正文起点**。`bodyOffset = PROBE_SIZE + THUMB_LEN` 这个式子在有元数据块时是错的，会让每个块都从错位处解密——文件播出来是噪声，而且不报错。SW 里为此多发一次 range 请求探 `SKEM`（`verify-sw-metadata.mjs` 用真实字节逐位比对来钉住这一点）。

2. **读元数据不能走播放 URL**。这是实际踩到的：Web 端所有播放地址（`/ske-local/…`、`/ske-decrypt?url=…`）都由 SW **解密**后返回，而元数据块在密文里——解密后的流里没有 `SKEM`，读出来永远是空。桌面端没这个问题，因为主进程直接读文件。所以 SW 增加了 `/ske-raw` 与 `/ske-raw-local`，返回**未解密**的容器字节。`verify-sw-raw.mjs` 里有一条断言专门钉死这件事：`/ske-decrypt` 的返回必须**不含** `SKEM`。

3. **明文大小 ≠ 容器大小**。容器比明文多出头部、预览、每块一个 tag。Web 端页面自己算不出明文大小，而它手上的 `rawSize` 是容器大小；直接拿来和块内 `size` 比较，就会得出「被截断」的错误结论。所以 `/ske-raw` 在响应头里带 `X-SKE-Plain-Size`，由 SW 从容器几何算出。

第 2、3 条的症状很像——都表现为面板显示「没有元数据」或「大小不一致」——但原因完全不同，一个是读错了地方，一个是量错了对象。

读取入口是**只读**的：它不修改容器，不缓存解密内容，也不把密码传给渲染进程（桌面端由主进程读，Web 端由 SW 读，安卓端由 `MetadataReader` 通过播放器自己的 `CipherBlockSourceFactory` 读）。

**安卓端必须走 `SkeHeader.parseContainer`**。这是实际踩到的坑：`SkeDataSource`、`DecryptedBytesReader`、`SkeBlockReader.readHeader`、`PreviewLoader`、`AudioTags` 都曾直接调用 `parse(probe)`，只解析 99 字节的探针，`bodyOffset` 就停在了固定值。元数据块于是被当成第一个正文档去解密，GCM 校验失败，App 报「密码错误，或文件已损坏」——而密码是对的，文件也是好的。

修法是加一个 `SkeHeader.parseContainer(prefix, readAt)`：它自己 peek 一次 `SKEM`，有块就把 envelope 传进 `parse`。所有读取路径都改走它。`NameMetaTest` 里两条测试钉住这一点——一条确认它能自己找到块并与显式传 envelope 的结果一致，一条确认老容器仍停在 99。

这类 bug 的共同点是**静默**：没有异常指向偏移量，只有一句「密码错误」。所以任何新增的读取路径都必须用 `parseContainer`，不要用裸 `parse`。

**面板必须分成两段**

面板里有两类数字，来源完全不同，**不能放在同一个列表里**：

| 段落 | 来源 | 内容 |
| --- | --- | --- |
| 容器内保存 | 解密块内 JSON | `name` / `mime` / `size`（有则有，无则无） |
| 当前读取 | 客户端现场推导 | 磁盘上的文件名、容器几何算出的明文大小、由名字推导的类型 |

混在一起的后果是「推导值」看起来像「保存值」，正好把最有意义的情况抹掉：**两者不一致的时候才是要看的**。所以两段之间有分隔线和各自的标题，标题按来源命名（“容器内保存” / “当前读取”），不按内容命名。

**大小不一致要显式警告**。块内 `size` 与容器几何算出的明文大小不同，说明正文被截断了——这是元数据唯一能主动发现的一类损坏，藏在两段里就没人看得见。

---

## 9. 预览内容生成规则（写端约定）

预览不是安全相关字段，但各端行为应一致，否则同一个源文件在不同端加密后观感不同：

| 规则 | 值 |
| --- | --- |
| 最长边 | 512 px（缩略图约 300 CSS px，2 倍屏仍清晰） |
| 编码 | JPEG，quality 80 |
| 最小体积 | `< 128` 字节视为无效，不写预览 |
| 成本上限 | 预览体积 `* 4 >= 源文件体积` 时放弃（1/4 规则） |
| 静态图 | 源图最长边 `<= 512` 时跳过（否则只是放大） |
| 视频抽帧位置 | 时长 30% 处（取最近的 I 帧） |
| 视频容器白名单 | `.mp4 .m4v .mkv .mov .avi .webm .ts .m2ts .flv .wmv .mpg .mpeg .3gp` |
| 视频解码优先级 | PyAV → 系统 ffmpeg → 跳过（CLI）；浏览器抓帧（Web）；`MediaMetadataRetriever`（Android） |

预览抽取失败**绝不**影响加密结果，只会得到 `THUMB_LEN = 0`。

### 9.1 自定义封面（用户指定）

上表是**自动**预览的规则。CLI 与桌面端另提供一条用户指定封面的路径：用户给一张图，它就成为该文件的预览，而不是去抽帧。

| 规则 | 值 |
| --- | --- |
| 入口 | CLI `ske encrypt -c <图片>`；桌面端「加密工作台 → 自定义封面」 |
| 适用范围 | **仅单个文件**；目录任务忽略该选项并按上表逐个抽帧 |
| 输入格式 | 任何能解码的静态图（JPEG / PNG / WebP / BMP / GIF / AVIF / HEIC / TIFF …） |
| 输出格式 | 与自动预览**完全相同**：最长边 512 px 的 JPEG q80 |
| 跳过规则 | 不套用「1/4 规则」与「静态图 `<= 512` 跳过」——那两条只为避免*生成*的预览得不偿失 |
| 失败处理 | **报错**，不静默降级：指定的封面读不到时不该悄悄产出一个没有封面的容器 |
| 体积上限 | 缩放后仍 > 2 MB 视为异常源并报错（正常 512 px JPEG 约 40 KB） |

容器层面没有任何新字段：自定义封面走的是同一条 `SKETH` 信封、同一套 AAD，因此**读端无需改动**，三个客户端都能正常显示。

> 因为封面会被重新编码为 JPEG，原图不会被原样塞进容器；这既压小了体积，也让「封面必须是 JPEG」这条读端假设继续成立。

---

## 10. 文件名加密（确定性）

目录名与文件名逐个路径分量加密，因此无需数据库即可从云端密文目录树重建明文树。

```
name_key = PBKDF2-HMAC-SHA256(password, NAME_SALT, 100_000, 32)
name_iv  = HMAC-SHA256(name_key, "ske-name-iv")[:12]          # 固定 IV
token    = BASE64URL_NO_PADDING( GCM_ENCRYPT(name_key, name_iv, UTF-8(分量), aad=None) )
```

- `NAME_SALT` 与 `NAME_IV_SEED` 是**常量**，改动会让所有历史文件名的密文失效（磁盘上没有数据库可以重算）。当前 `NAME_SALT = skenamesalt-00-s`（由 `ske-name-salt-00` 变更而来，旧目录需重新加密或改名）。
- 固定盐 + 固定 IV ⇒ 相同明文分量 → 相同 token（确定性；这本身泄露"同名文件"信息，是有意取舍）。换一个盐字符串不会提升任何安全性。
- token 字母表为 URL-safe Base64 且去掉 `=`，可直接作为 URL 路径与文件名。
- 落盘文件名 = `token + ".ske"`；解密时先去掉 `.ske` 再解 token。
- 加密路径时按 `/` 拆分、丢弃空分量、忽略反斜杠差异（`\` 归一化为 `/`）。

参考向量（密码 `sakura-pass`，`name_key = cc20be52…ba831c6`）：

| 明文 | token |
| --- | --- |
| `hello.mp4` | `-WDapQ3GsjxJfy6fEt-tJuO1fQSTvy6RgA` |
| `视频 测试.mkv` | `eaIwIMB5_6rIsHX-E9ylPnPDHCs2SH8ac7ZOiZ7zCk_b` |
| `樱花` | `d60HIehZAmgeaRpqWbNNYSvR13deXw` |
| `a` | `8F07rQb78nknIdjJwUquKi0` |

---

## 11. 版本与兼容性

本格式只有一个版本：`001`。

| 版本 | 正文 AAD | 预览信封 | 元数据块 | 说明 |
| --- | --- | --- | --- | --- |
| `001` | 39 字节前缀 + 22 字节 options（61 B） | 总是存在 | **可选** | 唯一版本，也是唯一发布过的版本 |

早期编号都是发布前的工作代号，现已全部移除：

| 旧编号 | 与 `001` 的差别 | 状态 |
| --- | --- | --- |
| 首个提交（无 AAD 形态） | 正文块不带 AAD | 已移除；遇到即报 `Unsupported version` |
| `002` | 没有预览信封，正文紧跟头部 | 已移除；同上 |
| `003` | 与 `001` 完全相同，只是版本字节不同 | 已重命名为 `001` |

| 实现 | 写出 | 读取 | 预览 | 元数据块 | `SHMAC` 校验 |
| --- | --- | --- | --- | --- | --- |
| CLI | `001` | `001` | 生成 + 读取 | 写入 + 读取 | 全量解密时校验 |
| 桌面端 | `001` | `001` | 生成 + 读取 | 写入 + 读取 | 不校验 |
| Web（浏览器加密） | `001` | `001` | 生成 + 读取 | 写入 + 读取 | 不校验 |
| Android | `001` | `001` | 生成 + 读取 | 写入 + 读取 | 全量解密时校验，流式播放不校验 |

> 其他版本字节一律拒绝（`TestFormatVersion::test_other_version_bytes_are_rejected` 覆盖
> `000` / `002` / `003` / `999`），把信封剪掉的 002 布局也无法解析
> （`test_container_without_envelope_is_rejected`）。

---

## 12. 测试向量

位置：`ske_android/app/src/test/resources/vectors/`，统一密码 `sakura-test-密码-123`，全部由 CLI 生成。

| 文件 | 大小 (B) | `THUMB_LEN` | SHA-256 |
| --- | --- | --- | --- |
| `cli_empty.ske` | 99 | 0 | `0053df307f97c953f6297c2b1dda38b5460b52fce94924cb9c8d4119ecdddd41` |
| `cli_empty.txt` | 0 | — | `e3b0c442…b7852b855` |
| `cli_sample.ske` | 2 300 147 | 0 | `6a28f7281c32a5cdd11198abaee865113aa6d62ddd1e4eccc70633eb759e31e0` |
| `cli_sample.txt` | 2 300 000 | — | `f22b9037120235adc709560a51e050a31f70802677749de40d9c05af99b598f6` |
| `cli_preview.ske` | 300 695 | 580 | `94c8446e398926d8e4596dd07c5ced93e42c95b10f9e21404d89a586b26883b4` |
| `cli_preview.txt` | 300 000 | — | `f2515fbb0c0e34bfb43b0fa75610932abc9552a249eac5f5b304dd3cb6104ddb` |

三个容器的版本字节都是 `001`，体积可直接用公式反推验证：

- `cli_empty.ske = 99`（头部 + options + 空信封，没有正文块）
- `cli_sample.ske = 99 + 2 300 000 + 3 * 16`
- `cli_preview.ske = 99 + 580 + 300 000 + 16`，其中 `580 = 564（JPEG）+ 16（标签）`
- `cli_preview.ske` 内的预览 JPEG 为 564 字节，SHA-256 为 `5dcc94925985cd211e78f7833c484c7b72c376ee502be9d1ca71fd3944e26760`

覆盖这些向量的测试：

- `ske_android/app/src/test/java/com/sakura/encryptor/core/crypto/SkeCryptoTest.kt`（密钥派生、文件名、nonce、几何、跨端解密、篡改检测）
- `ske_android/app/src/test/java/com/sakura/encryptor/core/media/PreviewEnvelopeTest.kt`（range 读取预览）
- `ske_android/app/src/test/java/com/sakura/encryptor/core/crypto/NameMetaTest.kt`（元数据块：写入、读取、偏移、损坏、超限）
- `tests/test_crypto.py`（Python 侧的同一批断言）
- `tests/test_name_meta.py`（元数据块 + 名字优先级：文件名优先、损坏回退、两者皆失报错）

> 上表的向量都**不带元数据块**，因此 `cli_empty.ske` 仍是 99 字节、`cli_preview.ske` 仍是 `99 + 580 + 300 000 + 16`。带元数据的容器体积为 `99 + THUMB_LEN + 21 + META_LEN + 正文`，没有固定向量，由上述测试动态生成验证。

### 12.1 各端对齐的验证现状

| 方向 | 手段 | 结果 |
| --- | --- | --- |
| CLI 自身 | `python -m pytest tests/` | 114 项通过 |
| CLI → Android | `SkeCryptoTest`（25 项，含跨端向量与篡改检测）+ `PreviewEnvelopeTest`（5 项）+ `NameMetaTest`（10 项） | 全部通过 |
| Android 写 → CLI 读 | Kotlin `SkeFileCipher.encryptFile` 生成容器（含缩略图），交给 `crypto.decrypt_file` / `decrypt_thumbnail` | 明文与预览均一致 |
| Web 写 → CLI 读 | Node 直接 import 真实 `useCrypto.js::encryptFileContent`，生成 0 B / 1.5 MB 容器，再交给 `crypto.decrypt_file` 解密 | 字节一致，版本均为 `001` |
| CLI 写 → Web 读 | Node 通过 stub（`self` / `fetch`）加载真实 `sw-decrypt.js`，调用 `createSession` / `handleFullRequest` / `handleRangeRequest` | 全量与 range 明文一致；错误密码被 `KEY_CHECK` 提前拒绝 |
| CLI 写 → 桌面端读 | `ske_desktop/scripts/verify-metadata.mjs`：Python 生成容器，Node 用真实 `ske-format.js` 读元数据并算正文起点 | 两端 `bodyOffset` 一致（实测 173），中文名正确 |

尚未覆盖的部分：

- Web 的**预览生成**（`createImageBitmap` / `<video>` 抓帧）依赖浏览器，只能在真机浏览器里验证；上表只验证了容器读写。
- 各端只接受 `001`，其他版本字节（含旧编号 `002` / `003`）一律拒绝，由
  `tests/test_crypto.py::TestFormatVersion::test_other_version_bytes_are_rejected` 覆盖。
- CI（`.github/workflows/release.yml`）只跑 Android 单测；`pytest` 与 Web 都没有 CI 步骤，Web 端目前**没有测试文件**。上面两条 Node 交叉验证是手工脚本，建议固化为 `scripts/` 下的命令并接入 CI，否则 Web 侧的格式回归无人拦截。

---

## 13. 常见错误与排查

| 现象 | 原因 |
| --- | --- |
| 报 `Unsupported .ske version` | 头部 8–10 字节不是 `001`（包括旧编号 `002` / `003`），或文件不是 `.ske` |
| 报 `Invalid magic number` | 前 8 字节不是 `SakuraEK`（例如旧容器用的是 `SakuraE`） |
| 报 `Wrong password.` | `KEY_CHECK` 常量时间比较失败，密码错误（无需解密正文） |
| 报 `Unsupported .ske options` | options 保留位非 0，或 `KDF_ITERATIONS` 超出 `1..2 000 000` |
| 报 `Corrupted thumbnail envelope` | 容器长度 < 99，或 `bytes[77:82] != "SKETH"` |
| 每块都能解密，最后报 `SHMAC mismatch` | 正文块被整块替换/重排/删减（单块标签仍有效，只有 keyed `SHMAC` 能发现） |
| 整文件解密通过但播放到中途报错 | 该块被截断；检查发布端是否按 `ENC_BLOCK_SIZE` 完整存储 |
| 列表里没有缩略图 | 该容器的 `THUMB_LEN = 0`（写端未能生成预览），属预期行为 |
| 文件名乱码 | 密码不同 → `name_key` 不同，token 解开是无效 UTF-8/GCM 标签失败 |
| 文件名乱码但内容正常 | 文件名被截断/改名，且容器**没有**元数据块（旧容器）。内容不受影响，只是名字回不来 |
| 报 `Metadata block too large` | `META_LEN > 64 KiB`，容器损坏或被构造 |
| 报 `Truncated metadata block` | 元数据块被截断 |
| 报 `Metadata decryption failed` | 密码错，或元数据块被篡改（正文可能仍然可用） |
| 有元数据块的容器解密出乱码 | 读端没算上元数据块的长度，正文起点偏移错误 |
| Web 请求 0 字节 `.ske` 得到 `416` | Web SW 的 range 逻辑对零长容器返回 `Range Not Satisfiable`；Android 侧返回空流。仅影响空文件，不涉及格式 |

---

## 14. 修改格式的检查清单

格式变更必须**同时**落地到各端，并更新测试向量：

1. `ske_cli/crypto.py`（规范基准）—— 先改这里。
2. `ske_web/src/composables/useCrypto.js`（写）+ `ske_web/public/sw-decrypt.js`（读，含 `SALT_AT` / `IV_AT` / `ENVELOPE_START` 等偏移常量）。
3. `ske_desktop/src/main/ske-format.js`（读）+ `media-router.js` / `webdav.js`（都要算正文起点）。
4. `ske_android/.../core/crypto/SkeFormat.kt` / `SkeHeader.kt` / `SkeFileCipher.kt`。
5. 用 CLI 重新生成 `vectors/*.ske` 与对应明文，同步更新 `SkeCryptoTest.kt` 里的硬编码期望值。
6. `python -m pytest tests/`、`cd ske_desktop && node scripts/verify-all.mjs`、`cd ske_android && ./gradlew test` 全绿。
7. 确认 `001` 仍可读（要变更就新增版本号，不能改写既有偏移语义）。
8. 更新本文档的 §2 布局、§3 常量表、§11 兼容性矩阵与 §12 向量表。

**不能做的事：**

- 不要把 `NAME_SALT` / `NAME_IV_SEED` 改成随机值：它们是文件名确定性加密的一部分，随机值会让目录树彻底无法重建。确有需要变更常量时，必须一次性接受历史文件名全部失效，并同步改各端与本文档 §10 的参考 token。
- 不要把 `CHUNK_SIZE` 改成动态值或与文件相关的值（随机访问与已存文件都会失效）。
- 不要复用 `MASTER_IV` 作为信封 nonce。
- 不要把 `THUMB_LEN` 改成明文长度（读端按"含标签"解释）。
- 不要在未提升版本号的情况下改变 AAD 组成或 options 布局。
- 不要新增"不带正文 AAD"的版本：`001` 就是因此被废弃的。
- **不要用 `FLAGS` 位标记可选块**：`FLAGS` 非 0 会让现有读端拒绝整个文件。可选性一律靠魔数探测表达（元数据块就是这么做的）。
- **不要给无元数据的容器写一个 `META_LEN = 0` 的空块**：那会让正文起点从 99 变成 120，破坏与旧容器的同构性。
- **不要按 `SKEM` 长度硬编码 `META_MAGIC_SIZE = 5`**：`SKEM` 是 **4** 个字符，`SKETH` 才是 5 个。照抄 `THUMB_MAGIC_SIZE` 会让魔数错位一字节，块永远探测不到。
- **不要在读取 `META_LEN` 之后才校验上限**：必须在分配内存前判断，否则恶意容器可以拖垮进程。

**引入可选块时的自查清单**（元数据块踩过的坑，适用于以后任何可选块）：

- [ ] 魔数长度按字面量算，不照抄其他魔数的常量。
- [ ] 无该块时一个字节都不写，正文起点与旧容器一致。
- [ ] 所有"算正文起点"的地方都更新了——不只是解密主路径，还有媒体路由、WebDAV 明文长度、流式播放。
- [ ] 长度字段在分配内存前校验上限。
- [ ] `SHMAC` 覆盖该块（无块时喂空串）。
- [ ] 该块的 AAD 与预览信封不同（魔数不同），不能互相冒充。
- [ ] 块内任何影响落盘路径的字段只取最后一段。
- [ ] 各端单测覆盖"有块 / 无块 / 块损坏 / 长度超限"四种情况。

---

## 15. 相关文档

- `README.md` / `README_EN.md` —— 产品能力与快速开始
- `docs/SKE-FORMAT.md` —— 本文（跨端字节级规范）
