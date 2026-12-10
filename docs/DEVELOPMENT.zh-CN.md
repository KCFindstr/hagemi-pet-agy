# 哈基米的工作原理

写给想修改她的人。她会做什么、怎么安装，请看 [README](../README.zh-CN.md)。

## 工作原理

```
Antigravity
├── 语言服务器 ──┐  会话列表、对话步骤、额度、模型列表、模型调用耗时、一句话补全
│                ▼
│        sidecars/pet/main.mjs   monitor → director → brain、stats
│           │              │
│           │              ▼  HTTP：长轮询和 POST（lib/panel.mjs）
│           │       侧边窗格 ── Sidecar 网页视图 ── 同一个渲染器
│           │       桌面 ── Electron 窗口（desktop/）── 同一个渲染器
│           ▼  Chrome DevTools 协议，隔离环境（仅在使用 --remote-debugging-port 时）
└── 应用窗口 ── 封闭的 Shadow DOM ── WebGL 网格绑定 + Canvas 粒子 + 气泡
```

- **渲染：** 每个姿势是网格上的一张贴图。根据每张图的关键点生成柔性权重，让头发、耳朵、头和腿发生形变，再加上弹簧跟随和转头视差。尾巴沿着线稿切成独立图层，摆动时不会带着旁边的头发一起变形，被尾巴挡住的部分先用 [LaMa](https://huggingface.co/Carve/LaMa-ONNX) 补画，大多数姿势再用 [Animagine XL 4.0](https://huggingface.co/cagliostrolab/animagine-xl-4.0) 细化，尾巴摆动时宝石也会保留自己的描边。眨眼是手绘风格的贴片，通过同一张网格变形。姿势之间用短暂的交叉淡入切换。
- **行为：** 代理运行时每 2 秒轮询一次，否则每 4 秒一次，并且只获取运行中对话的新步骤（`GetCascadeTrajectorySteps` 加 `stepOffset`）。还没完成的步骤会再次获取，直到完成，但最多往回 6 步，因为这个接口没有结束位置，而一个步骤可能带着整个文件。窗口隐藏时暂停渲染。
- **点击判定：** 每个姿势都带一个简化的轮廓（`renderer/rig.js` 里的 `HAGEMI.silhouette`），用作点击区域的 `clip-path`。点击判定交给浏览器，所以即使下面是插件的跨域 iframe，点她也有效；点在她旁边则会穿过去。
- **隔离：** 浮在窗口上时，桌宠运行在隔离环境和封闭的 Shadow Root 里，碰不到应用的 JavaScript 和样式，Sidecar 停止时也会干净地移除。在侧边窗格里，她有自己的页面。

### 她住在哪里

Antigravity 文档提供了 Hook 和 Sidecar，但没有让插件在应用上层绘制的方式，而 Hook 会在代理循环里为每次工具调用启动一个进程。所以这个插件从旁读取活动，绝不会拖慢你的代理，并使用了未公开的本地接口：`GetAllCascadeTrajectories`、`GetCascadeTrajectorySteps`、`RetrieveUserQuotaSummary`、`GetCascadeTrajectoryGeneratorMetadata`、`GetModelResponse` 等。

她可以出现在三个地方，由 Sidecar 自动选择：

- **侧边窗格**（默认）。Sidecar 在 `sidecar.json` 里声明网页视图（`has_web_ui`，入口 `SIDECAR_UI_ENTRYPOINT_AUX_PANE`），这是插件显示界面的官方方式。应用通过网关嵌入 `lib/panel.mjs` 提供的页面，网关会检查每个请求的令牌，所以页面会把自己地址里的令牌带到每个请求上。页面里运行的是同一个渲染器（`embedded: true`），消息改用长轮询和 POST 传递，而不是 DevTools 绑定，因为目前只能确定网关会转发普通请求。页面还会加载应用提供的 Sidecar `preload.js`，用来同步主题颜色和应用快捷键。框架看不到应用其他地方的焦点和输入，所以在窗格里她会报告自己可见，只根据代理是否空闲来决定打盹。
- **浮在窗口上**，前提是窗口的 DevTools 端口开着。2.32 及以前，Antigravity 会为自己的浏览器工具打开这个端口，并记录在 `DevToolsActivePort` 里。从 2.33 起，只有用 `--remote-debugging-port` 启动时才会打开，否则还会删掉残留的 `DevToolsActivePort`。她浮在窗口上时，窗格只显示一句提示，不会出现第二只她；端口关闭后，窗格会重新加载，把她接回来。窗格和窗口各自记住她的位置（`panelPosition` 和 `position`）。
- **飘在桌面上**，前提是用户开启了它（`desktopFloat`，默认开启）且已装好 Electron。Electron 不属于插件：`scripts/setup-desktop.mjs`，或设置卡片通过 `lib/electron-setup.mjs`，从 GitHub 下载 `desktop/package.json` 锁定的版本（失败时改用 npmmirror，可用 `ELECTRON_MIRROR` 指定），用 `SHASUMS256.txt` 校验后解压到 `<dataDir>/desktop-runtime`。`lib/desktop-pet.mjs` 带着面板服务器的端口和令牌启动 `desktop/main.mjs`，它用 `?host=desktop` 加载和窗格相同的页面。窗口透明、铺满工作区，除非打开了聊天或设置，否则不抢焦点，也不接收鼠标。只有光标在她身上（`root.elementFromPoint`）或菜单打开时，渲染器才让窗口接收鼠标，其他地方的点击都会穿过去。窗口会盯着 Sidecar 进程，随它一起退出；两分钟内崩溃三次，她就回到窗格。她飘在桌面上时，CDP 浮动会暂停，窗格显示一张带聊天、设置和回来按钮的卡片。位置存在 `desktopPosition`，显示器存在 `desktopDisplay`。

**Antigravity 更新可能让这些失效。** 应用本身不依赖它们，所以最坏的情况是她不再出现或不再有反应。已在 Windows 上测试。针对 Antigravity 2.33.0：窗格页面在应用外运行，使用正在运行的应用语言服务器的实时数据；浮动路径在 Edge 中针对一个带调试端口的替身页面运行过。她的窗格还没有在应用内部实际检查过。macOS 和 Linux 的路径已实现，但还没在真机上试过。

### 状态面板里的数字

鼠标停在她身上时，先显示额度，再显示当前对话：正在运行的那个，否则是你最后打开或改动的那个。这些数字来自 `GetCascadeTrajectoryGeneratorMetadata`，每次模型调用一条。每条都会重复完整的系统提示词，所以 `lib/stats.mjs` 从不从头读：先在步数之后试探，找到记录末尾（空回复只需约 1 毫秒），之后只用 `generatorMetadataOffset` 取新条目，而且只在步数变化后才取。它只保留最近 12 次调用的几个数字。

- **上下文：** 最近一次调用的 `estimatedTokensUsed` 除以 `maxContextTokens`。进度条在 75% 时从紫色变橙色，90% 时变红色。
- **Token/秒：** 最近 8 次流式输出至少 1 秒的调用中，全部输出 Token 除以流式输出时间。思考内容也在这段时间里输出，所以也算在内。只有工具调用的回复会一次性到达，会被算成每秒几千 Token，所以不计入。
- **首字延迟：** 最近 8 次调用 `timeToFirstToken` 的中位数，因为偶尔一次启动慢很常见。
- **步数：** 该对话中你最后一条消息之后的步数。

代理一行在最长的一轮超过一分钟后，会附上它已经运行的时间。“上下文很大”的反应现在也计入缓存命中的输入：步骤里的 `inputTokens` 只是没命中缓存的部分。

### 聊天

`lib/chat.mjs` 在内存里保留最近 20 条消息，以一个 `prompt` 发给 `GetModelResponse`，和她的吐槽用的是同一种已验证的格式，前面是带人设和少量实时信息（时间、代理、额度，以及对话标题，除非「她能看到什么」设为最少）的系统部分。服务器可能不报错就丢掉不认识的字段，所以只有先说对了一个小红方块颜色的模型，截图才会作为内联 `media` 发给它；这个测试每次运行每个模型只做一次，结果会写进日志。否则就在计划模式下用 `agy -p` 看图，图片放在临时目录里。模型按顺序尝试：AI 吐槽选的模型，然后是其他还有额度的 Gemini 模型。429 让模型休息 10 分钟，5xx 或超时休息 2 分钟，404 休息 6 小时；400、401 和 403 立即失败。所有模型都在休息时，仍会试最早醒来的那个。截图在桌面上来自 Electron 的 `desktopCapturer`（她的窗口会先淡出），浮在应用窗口上时来自 `Page.captureScreenshot`；窗格里无法截图。`agy` 看屏幕时创建的对话会被 Sidecar 忽略：按它的 ID，以及看屏幕结束后再过一次轮询之前出现的所有新对话。

### 压缩上下文

用户消息里的 `/compact` 或一个检查点步骤会让她缩成一团（`REACTIONS.compact`，紧急）。每轮只反应一次。在两次轮询之间完成压缩并进入空闲的对话，会通过快速读取最新步骤被捕捉到；只做了压缩的一轮不会再触发完成反应。

### 远程控制

她只住在桌面应用里，不会出现在远程控制的网页端。网页端运行在你另一个浏览器里，DevTools 端口够不到，而且 Antigravity 在那里关闭了插件面板。Sidecar 会继续在主机上运行，所以回到桌面窗口时她的状态是最新的。

## 开发

需要 Node 22 或更高版本。没有运行时依赖，也不需要构建。

把当前代码（包括你的改动）装进应用，以及再卸载掉：

```bash
npm run install:local
```

```bash
npm run uninstall:local
```

```bash
npm test
```

```bash
npm run preview
```

`preview` 会在 http://127.0.0.1:7891 打开排练舞台，每个状态、动作和台词都有按钮，不需要 Antigravity。其中 **Chat** 和 **Desktop** 两组会模拟回复、错误和每个安装状态，不会调用模型，也不会下载任何东西。`npm run dev` 会让 Sidecar 连接正在运行的应用，不安装任何东西，并输出详细日志，同时在 http://127.0.0.1:7892 提供她的侧边窗格页面，可以用任何浏览器打开。

想在开发模式下试桌面窗口，先在开发数据目录里装一次 Electron（约 110 MB，已被 Git 忽略），再运行 `npm run dev`：

```bash
node scripts/setup-desktop.mjs --dir .dev-data/desktop-runtime
```

`HAGEMI_ELECTRON` 可以指向任意其他 `electron` 可执行文件，在 `desktop/` 里 `npm install` 也行。`npm run install:local` 不会复制 `desktop/node_modules`。

README 里的动图和截图都是在排练舞台上录制的，不会录到真实应用，画面里只有虚构数据。修改美术或台词后可以重新录制。需要 Edge 或 Chrome，以及带 Pillow 的 Python：

```bash
npm run media
npm run media -- --lang zhs
npm run media -- --lang zhs touch stills
```

英文版输出到 `docs/media/`，中文版输出到 `docs/media/zhs/`。写上场景名就只重录这些：hello、reactions、work、subagents、quota、touch、drag、dock、language 和 stills。

修改姿势或关键点（`tools/landmarks.json`）后需要重新生成绑定数据。需要带 Pillow 和 numpy 的 Python：

```bash
npm run build:rig
```

这一步会重置尾巴下方的图层，所以之后要重新补画。补画还需要 `opencv-python-headless`、`onnxruntime` 和模型文件（不在本仓库中）：

```bash
npm run build:under -- --model path/to/lama_fp32.onnx
```

它最后会验证：尾巴静止时，所有图层合成后与原图完全一致。单独运行验证用 `npm run build:under -- --check`。

如果想用更大的模型重画这些图层，可以用 `tools/colab_inpaint.ipynb` 在 Colab GPU 上运行 [Animagine XL 4.0](https://huggingface.co/cagliostrolab/animagine-xl-4.0)，以 LaMa 的结果为起点。这一步是可选的。发布的图层中有 37 个姿势用到了它：

```bash
npm run build:under -- --export crops.zip
```

把 `crops.zip` 上传到 notebook，再把它下载的结果 zip 拿回来。`--import` 只改写尾巴下方的图层，并重复同样的验证：

```bash
npm run build:under -- --import results.zip --variant s050_a
```

## 源码更新

更新来自 `KCFindstr/hagemi-pet-agy` 的 GitHub Release。更新器获取最新的正式版本（草稿和预发布版本不算），把它的标签解析成提交，再与已安装的提交比较，所以比该版本还新的副本视为最新。发布第一个版本之前不会提示更新。启用 `autoCheckUpdates` 时，在启动 15 秒后及每 6 小时检查一次；关闭后仍可手动检查。请求只包含公开仓库、版本及提交信息，不发送应用凭证或对话数据。

**发布更新的方法：发布一个 GitHub Release**，标签（例如 `v0.1.2`）指向 `main` 上的提交。先更新 `plugin.json` 的版本号，因为卡片显示的是标签，更新后她报告的是 `plugin.json`。

`autoInstallUpdates` 开启时（默认开启），后台检查发现新版本会自动安装；关闭时，以及你手动检查时，卡片会提供 ✨ 按钮。安装后她会重启，并说出更新到了哪个版本。只有位于 `<geminiDir>/config/plugins/hagemi-pet-agy` 的已安装 Git 副本可以自行更新，复制安装和开发目录会显示手动更新说明。更新需要 PATH 中可找到 Git。在 Windows 上路径比较不区分大小写；只有在发布的提交还不认识时，才会把浅克隆补全；GitHub 已不认识的提交视为分叉。存在已跟踪或未跟踪的本地修改，或分支历史分叉时会停止。更新器从固定的上游地址取回提示中的确切提交，再次检查本地修改和祖先关系，并通过 `git merge --ff-only` 更新。不会执行 `reset --hard`、删除插件或修改独立的设置及用量目录。成功后 Sidecar 正常退出，由 `restart_policy: always` 重新加载代码和界面，不依赖未公开的插件更新 RPC。

`npm run preview` 包含模拟的 **Updates** 状态及检查、安装按钮，不会更新任何文件。`test/updater.test.mjs` 在临时 Git 仓库中验证实际快进更新、并发请求、本地修改保护、失败处理及重启请求。

## AI 吐槽的限制

调用模型要通过下面每一项检查。小事依然用写好的台词，不花钱。

| 限制 | 默认值 | 可设置 |
| --- | --- | --- |
| 模型 | `Gemini 4 Hydrogen (Low)` | 你列表里的任何模型 |
| 哪些时刻 | 一轮完成、出错、子代理、额度变化、深夜等，随话量调整 | 话量 |
| 两次调用的最短间隔 | 2 分钟 | 是 |
| 每小时 / 每天次数 | 30 / 300 | 是 |
| 每天估算 Token，包含提示词和回复 | 200,000 | 是 |
| 评论模型额度低时暂停 | 低于 10% | 是 |
| 每次调用附带的摘录 | 用户约 200 字以内，代理约 1000 字以内，先清理敏感内容 | 上下文范围 |
| 只在你看着时 | 窗口聚焦且可见 | 是 |
| 同样的情况重复调用 | 6 小时内不会 | |
| 失败之后 | 退避 2 到 60 分钟，期间改用台词 | |

调用走 Antigravity 自己的本地语言服务器，使用你已登录的账号，所以不需要 API Key，也会计入你的正常额度。Token 数是估算值，因为接口不返回用量。AI 生成的吐槽会带 ✦ 标记，当天用量可以在设置面板里看到。

设置保存在 `~/.gemini/antigravity/sidecar_data/hagemi-pet-agy/pet/data/settings.json`。
