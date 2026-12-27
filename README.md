# 北斗 Web 地图编辑器 (mxd_webmap)

北斗冒险岛 v83 的 Web 地图编辑器，[HaCreator](https://github.com/HA-client/HaSuite) 的 Web 重构版。
直接读写北斗客户端散装 `img` 文件与服务端 WZ XML，双端同步，无需手动转换格式。

「北斗」是 GitHub 组织 [BeiDouMS](https://github.com/BeiDouMS) 开发的冒险岛 GMS v83 服务端项目：
服务端 [BeiDou-Server](https://github.com/BeiDouMS/BeiDou-Server) 基于 [Cosmic](https://github.com/P0nk/Cosmic)
汉化优化，客户端可从其 [Release](https://github.com/BeiDouMS/BeiDou-Server/releases) 下载。

前端为原生 JavaScript + Canvas 2D，后端为 Python 标准库 HTTP 服务，无任何构建步骤，clone 即用。

## 功能特性

- **图层化编辑**：背景 / 地板 / 贴图 / 前景 / 生命（NPC·怪物）/ 传送门 / 绳梯立足点，逐层拾取与绘制，渲染顺序与客户端一致
- **素材库放置**：目录树浏览 obj / tile / life 素材，懒加载缩略图；支持导入自定义 PNG（按缩放压缩后写入 `acc1/custom`，自动备份）
- **游戏视野预览**：按 v83 客户端 `draw_layer` 逆向公式实时取景，相机夹紧地图 VR 边界，分辨率对齐客户端 `config.ini`
- **框选铺地板**：在 90×60 官方拼块网格上拖框生成整片平台，自动挑选边缘/变体 tile
- **地板材质切换**：材质应用到全层（21 种兼容材质），只改地图 `tS` 引用，不触碰受保护文件
- **辅助工具**：磁性吸附、复制粘贴、框选批删、撤销重做、右键层级菜单、背景 cx/cy 平铺参数、贴图按层筛选
- **地图 BGM**：浏览/搜索客户端全部 BGM 曲目（179 首），可选择文件夹列出本地 MP3（数量不限、滚动增量加载，分隔线下方，按需点「应用」才导入该首），本机试听，修改地图 `info.bgm`，随草稿与导入双端同步写入；面板默认折叠为一行，右侧显示当前曲目
- **草稿箱**：本地 JSON 草稿，随时载入 / 删除，不影响游戏数据
- **导入双端**：一键写回客户端 `img` + 服务端 `wz/` 与 `wz-zh-CN/` 两份 XML，写入前自动备份
- **缩放烘焙**：导入素材的缩放比例在导入双端时烘焙进像素，游戏内尺寸与编辑器一致
- **安全保护**：仅白名单内的自制地图可编辑，官方地图只读；条目编号自动重排，避免客户端进图崩溃

## 环境要求

| 组件 | 说明 |
| --- | --- |
| 北斗 v83 客户端 | 散装目录结构 `Data/**/*.img`（Map / Obj / Mob / Npc 等），见 [BeiDou-Server Releases](https://github.com/BeiDouMS/BeiDou-Server/releases) |
| 北斗服务端 | [BeiDou-Server](https://github.com/BeiDouMS/BeiDou-Server) 的 `gms-server`（基于 [Cosmic](https://github.com/P0nk/Cosmic) 汉化优化），含 `wz/` 与 `wz-zh-CN/` 的 `Map.wz` XML |
| wzcli 工具 | 源码见 [tools/wzcli/wzcli.cs](tools/wzcli/wzcli.cs)，本编辑器配套的自研 C# CLI，基于 [MapleLib](https://github.com/HA-client/HaSuite) 编译，用于精灵 PNG 导出与素材写入（`exportpng` / `addpiece`） |
| Python | 3.8+ |
| Python 依赖 | `Pillow`、`pycryptodome` |
| ffmpeg | 仅导入自定义 BGM 时需要（转码为客户端兼容 MP3），路径由 `server.py` 的 `FFMPEG` 自动探测或手动指定 |

> 本工具是北斗 v83 服务端工具链的一环，依赖上述本地环境；单独 clone 本仓库无法直接运行。

## 安装

```bash
git clone https://github.com/SC2Player/mxd_webmap.git
cd mxd_webmap
pip install pillow pycryptodome
```

## 配置

编辑器各路径集中在 `server.py` 顶部常量，按自己的目录布局修改：

| 常量 | 默认值 | 说明 |
| --- | --- | --- |
| `GMS` | （按本机北斗目录填写，如 `D:\BeiDou`） | 北斗客户端 + 服务端根目录，其余路径均由它派生 |
| `CUSTOM_MAPS_FILE` | `scripts/custom_maps.txt` | 仓库内置可编辑地图白名单，每行一个 9 位编号，`#` 为注释；修改即时生效，无需重启。本机若存在 `../scripts/custom_maps.txt`（与 `check_map_ready.py --all` 共用）则优先读外部那份 |
| `WZCLI_DIR` | `../tools/wzcli` | wzcli 工具目录 |

`EDITABLE_MAP`（`100010000`）为保底可编辑地图，始终在白名单内。

## 启动

```bash
python -X utf8 -I server.py        # 默认端口 8085
python -X utf8 -I server.py 9000   # 指定端口
```

浏览器打开 <http://127.0.0.1:8085> 即可使用。

> `-X utf8 -I` 保证 Windows 下以 UTF-8 模式运行，避免路径/中文编码问题。

## 使用指南

### 界面布局

右侧为图层 / 工具 / 属性面板（可整栏收起，各菜单也可点击标题独立伸缩，状态自动记忆；「地图 BGM」默认折叠为一行并在行右侧显示当前曲目），左侧为素材区，中间为画布。顶部地图编号输入框可载入全部官方地图；白名单外的地图显示「只读」徽标，导入与保存按钮禁用。

### 基本操作

| 操作 | 方式 |
| --- | --- |
| 选择 / 拖拽 | 左键点击元素（仅作用于当前激活图层） |
| 框选 | 左键拖空白区域，可整体拖动、`DEL` 批量删除 |
| 平移 / 缩放 | 空格或中键拖动 / 滚轮 |
| 复制 / 粘贴 / 剪切 | `Ctrl+C` / `Ctrl+V` / `Ctrl+X`（粘贴自动偏移并重排编号） |
| 撤销 / 重做 | `Ctrl+Z` / `Ctrl+Y` |
| 删除 | `DEL` |
| 改元素所属地图层 | 选中 obj / tile → 属性面板「地图层」下拉（层 0-7） |
| 磁性吸附 | 工具栏「🧲 吸附」开关，默认开启；属性面板输入坐标与粘贴不吸附 |
| 框选铺地板 | 点选一个地板块确定风格后拖框生成整片平台 |
| 放置素材 | 素材区点击 piece → 画布单击放置；`Shift+点击` 连续放置；`ESC` / 右键取消 |
| 导入自定义素材 | 素材区「导入素材」：填分类 + 缩放% / 最大边 + 目标层 → 多选 PNG 导入 |
| 传送门 / 绳梯 | 使用对应绘制工具，属性面板修改 `pt` / `tm` / `tn` 等字段 |
| 游戏视野预览 | 工具栏「🎮」按钮，取景框可拖动、双击复位 |

### 小地图 / 大地图画布

编辑器工具栏点「🗺 地图画布」打开 `/maps.html?map=<当前地图>`（也可直接访问），包含两个只读画布：

- **小地图画布**：按 `miniMap` 节点绘制 `miniMap/canvas`（1/2<sup>mag</sup> 缩小的 16 位色位图），
  世界坐标换算 `mx = (wx−centerX)/2^mag + canvasW/2`、`my = (wy−centerY)/2^mag + canvasH/2`。
  支持「原图 / 叠加 / 程序重绘」三种模式：叠加层按立足点 `#FFFF99`、绳梯 `#BB77DD`、传送门红点绘制，
  并叠加 `info.mapMark` 徽章与玩家点；程序重绘模式直接由当前地图几何现算，编辑后即时反映；可拖动定位、导出 PNG。
- **大地图画布**：按 `WorldMap/WorldMap.img` 与 `WorldMapNNN.img` 绘制 `BaseImg` 底图、
  `MapList` 点位（`spot` + `mapNo`，`type` 0=城镇 / 1=普通 / 2=副本组 / 3=总览区域）与
  `MapLink` 跨区域跳转图标；自动定位当前地图所在点位，点地图编号可在编辑器中打开。

后端通过 `wzcli exportpng` 导出 canvas 并按源文件签名缓存到 `mapcanvases/`，不修改客户端或服务端数据。

### 修改地图 BGM

右侧「地图 BGM」默认折叠为一行，行右侧显示当前地图的 `info.bgm`；点击标题展开后，可在搜索框输入关键词过滤曲目，下拉选中后点「▶ 试听」在本机播放（不改动游戏），点「应用」写入地图 `info.bgm`（支持 `Ctrl+Z/Y` 撤销/重做）。

下拉框分为两段：**原有 BGM 在前，所选文件夹的 BGM 在后**，中间以分隔线分开，可手动选择任意后面的曲目试听或应用（候选曲目以 `★ (待导入)` 标记）。曲目列表支持关键词搜索与滚动增量加载（每次渲染 150 条，滚到底自动追加，**没有 100 首上限**）。

想用自定义音乐时，点「📂 选择文件夹（列出 BGM）」选择含 `.mp3` 的文件夹（**数量不限**）：**此时只把文件列在下拉框，不写入客户端或服务端的任何文件**；「▶ 试听」直接用本地文件播放。只有手动选中某首待导入曲目并点「应用」时，才校验单首 ≤15MB，经 ffmpeg 转码为客户端兼容规格（MPEG-2 Layer III / 22050Hz / 80kbps / 无 ID3·Xing 标签）并把**这一首**打包为 WZ `Sound_DX8` 节点写入客户端 `Data/Sound/BgmCustom.img`、同步 `wz/Sound.wz/BgmCustom.img.xml`（曲目名 `BgmCustom/<文件夹名>_<文件名>`，含中文时改用当前时间戳命名，同名自动加 `_2` 不覆盖），同时写入地图 `info.bgm`。只读地图仅可试听，不可修改 BGM。「应用」只改编辑器内存，还需按 `Ctrl+S` 存草稿并点「🚀 导入双端」才会写回地图 `img` 与服务端两份 XML，重启服务端生效。

### 保存与发布流程

1. 编辑地图
2. **📝 保存草稿**（`Ctrl+S`）：只写本地草稿 JSON，不影响游戏
3. 确认无误后 **🚀 导入双端**：写客户端 `img` 与服务端两份 XML（写入前自动备份 `.applybak`）
4. 重启游戏服务端（`start_server.bat`）生效

> 缩放比例（`sc` 字段）仅存于草稿；导入双端时服务端会将其烘焙进素材像素。多帧动画素材暂不支持烘焙，烘焙失败会整体中止、不会写半张地图。

## 项目结构

```
webmap/
├── server.py      # 后端：HTTP API、双端写入、缩放烘焙、草稿管理
├── webmap.js      # 前端：Canvas 2D 渲染与全部编辑交互
├── index.html     # 面板布局
├── maps.html / maps.js  # 小地图 / 大地图 Canvas 画布（只读预览与程序重绘）
├── wzimg.py       # MapleStory 散装 .img 编解码器（MapleLib 的 Python 移植，含 WZ AES 解密）
├── map_list.txt   # 地图编号参考
├── sprites/       # 精灵 PNG 缓存（wzcli 导出生成，不入库）
├── mapcanvases/   # 小地图/大地图 canvas PNG 缓存（运行时生成，不入库）
├── drafts/        # 草稿 JSON（运行时生成，不入库）
└── baked_scales.json  # 缩放烘焙缓存（运行时生成）
```

## WZ 内容拆分

北斗客户端与服务端使用两种数据形态，拆分手段也分两条路线：

| 形态 | 位置 | 特点 |
| --- | --- | --- |
| 客户端散装 img（folder-WZ） | `Data/Map/.../<id>.img` | 每个 img 是独立的 WZ image blob，字符串经 WZ AES（AES-256-ECB 派生 keystream）加密，无需解包 `.wz` 归档 |
| 服务端 XML | `wz/Map.wz/.../<id>.img.xml`、`wz-zh-CN/` | 纯 XML，服务端 `language: zh-CN` 时优先读 `wz-zh-CN/` |

### wzcli（C# 工具，基于 MapleLib net48）

本编辑器配套的自研 CLI，源码已随本仓库开源：[tools/wzcli/wzcli.cs](tools/wzcli/wzcli.cs)，
单文件、无其它依赖，引用 MapleLib.dll（出自 [HaSuite](https://github.com/HA-client/HaSuite)，本仓库不随附）编译：

```
csc.exe /r:MapleLib.dll /out:wzcli.exe wzcli.cs
```

它是精灵导出与素材写入的主力工具：

```
wzcli listwz <List.wz>                     列出条目
wzcli dump <img> [maxdepth]                打印节点树
wzcli img2xml <img> <out.xml>              导出 XML
wzcli verify <img>                         深度解析验证
wzcli tilecheck <map.img> [候选set...]     检查候选 tile set 对地图 piece 的覆盖率
wzcli exportpng <img> <outDir>             导出 img 全部 canvas 为 PNG + manifest.json
wzcli addpiece <objImg> <l0> <l1> <png...> 追加自定义 piece（每张 PNG = 独立单帧 obj）
wzcli addcanvas <img> <parent> <name> <png> 替换/插入 canvas 节点
wzcli replacepng <objImg> <l0> <l1> <piece> <png> 替换 piece 像素
```

编辑器内部即调用 `exportpng` 生成 `sprites/` 缓存（manifest 由服务端 XML 合并帧 delay），
调用 `addpiece` 写入导入的自定义素材。

### wzimg.py（Python 编解码器）

本仓库自带的散装 img 编解码器，MapleLib（WzBinaryReader/Writer/WzMutableKey）的 Python 移植，
不依赖 wzcli 即可直接解析/生成 img，适合离线分析与批处理脚本：

```python
import wzimg
# 读取节点树 / 修改后写回散装 img，详见 wzimg.py 模块 docstring
```

> WZ 格式要点（字符串加密、节点类型、Canvas 布局）见 `wzimg.py` 顶部注释，可作为格式参考资料。

## HTTP API

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/api/map?map=<id>` | GET | 读取地图完整数据（含节点、精灵集引用） |
| `/api/maps` | GET | 全部可载入地图清单 |
| `/api/objects` | GET | obj 素材集目录 |
| `/api/tileset` | GET | tile 素材集数据 |
| `/api/names` | GET | NPC / 怪物名称 |
| `/api/preview` | GET | 素材代表帧缩略图（按需导出 + 缓存） |
| `/api/export` | GET | 整图导出（合并动画帧 delay） |
| `/api/client_res` | GET | 客户端实际分辨率（读 `config.ini`） |
| `/api/minimap?map=<id>` | GET | 小地图节点与 canvas PNG 地址、mapMark 标记资源 |
| `/api/minimap/regen` | POST | 写入前端生成的小地图（scene PNG + width/height/centerX/centerY/mag）到地图 .img：wzimg 更新 miniMap 整数 → wzcli addcanvas 替换画布 → 同步双端 XML，失败自动回滚 |
| `/api/worldmap?region=<name>` / `?map=<id>` | GET | 大地图区域的底图、点位、跳转图标；按地图编号自动定位区域 |
| `/api/worldmap/find?map=<id>` | GET | 反查地图编号所属的大地图区域与点位 |
| `/api/bgms` | GET | 客户端 `Sound/Bgm*.img` 全部 BGM 曲目清单（含 `custom` 自定义曲目） |
| `/api/bgm/audio?name=Bgm03/SnowyVillage` | GET | 提取指定曲目的 MP3 供浏览器试听（支持 `Range`） |
| `/api/bgm/import` | POST | 按需导入指定 MP3 到 `Sound/BgmCustom.img` 并同步服务端 XML |
| `/api/drafts` | GET | 草稿列表 |
| `/api/draft` | POST | 草稿保存 / 删除 / 载入 |
| `/api/apply` | POST | 导入双端（客户端 img + 服务端双份 XML，含缩放烘焙） |
| `/api/save` | POST | 单端保存 |

静态资源：`/` 页面、`/sprites/*` 精灵 PNG（1 小时缓存）。

## 已知限制

- tile / obj 的 z 序为近似排序（按层号 + 绘制序），与客户端精确 z 排序可能有少量差异
- 少量精灵导出失败时以占位圆点显示（启动时提示失败数量）
- 元素缩放仅支持 `acc1/custom` 单帧素材，其余素材集与多帧动画不做烘焙（返回错误而非静默失效）
- `wzimg.py` 对个别 Obj img（如 `acc1.img` / `houseGS.img`）存在 0x1B 反序列化问题，仅影响离线分析，不影响编辑器（delay 取自服务端 XML，PNG 由 wzcli 导出）

## 维护记录

开发与维护历史（功能迭代、问题根因分析、实测记录）见 [CHANGELOG.md](CHANGELOG.md)。

## 致谢

- [BeiDouMS/BeiDou-Server](https://github.com/BeiDouMS/BeiDou-Server) —— 北斗服务端项目（基于 [Cosmic](https://github.com/P0nk/Cosmic) 汉化优化），本编辑器的目标平台
- [HaCreator](https://github.com/HA-client/HaSuite) / [MapleLib](https://github.com/HA-client/HaSuite) —— WZ 格式解析与地图编辑的参考实现
- `draw_layer` 背景渲染公式对照 HaCreator / MapleLib 源码逆向核实

## 免责声明

本项目仅供学习与研究使用，请勿用于任何商业用途。
