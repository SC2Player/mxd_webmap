// webmap.js v4.1 - 北斗地图编辑器 (图层系统重构版 + BGM 修改/试听)
// 交互: 左键=选择/拖拽(限激活层) | 空白拖=框选(限激活层) | 空格/中键拖=平移 | 滚轮=缩放
//       素材点击=放置模式(横幅提示 · 单击放置一次 · Shift=连放 · ESC/右键=取消)
// 图层: 背景/地板/贴图/前景/生命/绳梯立足点/传送门 — 渲染顺序固定, 激活层决定拾取/放置/工具
// 背景: 屏幕锚点 + rx/ry 视差 (sx = x - view.x*rx/100), ani=0 用静态 back/no, ani>0 用 ani 组
const $s = id => document.getElementById(id);
let cv = $s("cv"), ctx = cv.getContext("2d");   // let: 生成小地图时临时换到离屏画布

// ---------- 全局状态 ----------
let MAP = null;
let currentMap = new URLSearchParams(location.search).get("map") || localStorage.getItem("bd_map") || "100010000";
let mapEditable = true;
let SPRITES = {};            // {set: {key: {png, origin, z, delay?}}}
let IMG = {};                // {set/key: Image}
let view = { x: -450, y: -620, z: 0.8 };
let sel = null;              // {type, list, idx, entry, layer?}
let selBatch = [];           // 框选批量 (限激活层)
let placeMode = null;        // {type, label, ...payload}
let toolMode = "select";
let fhDraft = null, ropeDraft = null;
let drag = null, dragRect = null, spaceDown = false, dirty = false;
let pendingApply = false;   // 草稿已保存但尚未导入双端
let lastDraftFile = null;   // 最近保存/载入的草稿 (删除时用于状态回退)
let objTarget = (() => { const v = localStorage.getItem("bd_obj_layer"); return /^[0-7]$/.test(v || "") ? v : "0"; })(), tileTarget = "0";   // tile/obj 放置目标地图层
// 贴图显示筛选: [] = 全部, 否则为选中的地图层号数组 (可多选)
let objLayerFilter = (() => {
  const raw = localStorage.getItem("bd_obj_filter");
  if (!raw || raw === "all") return [];
  const u = [...new Set(raw.split(",").filter(x => /^[0-7]$/.test(x)))];
  return u.length >= 8 ? [] : u.sort((a, b) => +a - +b);
})();
function objFilterActive() { return objLayerFilter.length > 0; }
function objLayerShown(name) { return !objFilterActive() || objLayerFilter.indexOf(String(name)) >= 0; }
function saveObjFilter() { localStorage.setItem("bd_obj_filter", objLayerFilter.length ? objLayerFilter.join(",") : "all"); }
let lifeCat = "mob";
let lastAssetLayer = null;
let libCache = { obj: null, back: null, mob: null, npc: null };
let BGMS = [];          // 客户端 Sound/Bgm*.img 全部曲目 ('<img>/<sound>')
let bgmAudio = null;    // 本机试听 Audio 实例
let bgmBlobUrl = null;  // 试听未导入本地 MP3 时创建的 blob URL
let pendingBgmFiles = new Map();  // 'pending:<相对路径>' -> {file, path, folder, name, importedBgm}
let selectedBgm = "";   // 下拉当前选中的值 ('pending:...' 或 '<img>/<sound>')
let bgmViewItems = [];  // 当前过滤后的曲目条目 [{value, text, kind}]
let bgmViewCounts = { orig: 0, custom: 0, pending: 0 };
let bgmViewLimit = 150; // 分批渲染条数 (滚动到底自动追加, 无总量上限)
const ANIM_DEFAULT_MS = 100;
// 磁性吸附 (默认开): 只在鼠标拖动/点击放置时生效, 属性面板输入坐标 / 粘贴不吸附
let snapOn = localStorage.getItem("bd_snap") !== "0";
const SNAP_PX = 8;       // 屏幕像素阈值 (换算为世界坐标阈值)
const SNAP_GRID = 4;     // 没有对齐目标时的网格兜底 (4px)
let clipboard = null;    // {items:[{type, layerName, entry(深拷贝)}], count}
// 框选铺地板 (地板层): 开启后点选地板块风格 → 画布拖框 → 按 上沿/侧边/下沿/填充 自动生成整片地板
let tileBoxOn = localStorage.getItem("bd_tilebox") === "1";

// ---------- 图层定义 ----------
const LAYER_DEFS = [
  { id: "back",   name: "背景" },
  { id: "tile",   name: "地板" },
  { id: "obj",    name: "贴图" },
  { id: "front",  name: "前景" },
  { id: "life",   name: "生命" },
  { id: "guide",  name: "绳梯/立足点" },
  { id: "portal", name: "传送门" },
];
let LAYERS = [];
let activeLayer = "obj";

// ---------- 动画时钟 ----------
let animClock = 0, animLast = 0, animSpeed = 1;
function animTick(t) {
  if (animLast) animClock += (t - animLast) * animSpeed;
  animLast = t;
  if (MAP && document.visibilityState === "visible") draw();
  requestAnimationFrame(animTick);
}
// 按每帧 delay(ms) 数组求当前帧 (delay 缺省 100, 随 animSpeed 缩放)
function animFrameIndex(delays) {
  const ds = delays.map(d => Math.max(16, +d || ANIM_DEFAULT_MS) / animSpeed);
  let total = 0; for (const d of ds) total += d;
  let t = animClock % total;
  for (let i = 0; i < ds.length; i++) { t -= ds[i]; if (t < 0) return i; }
  return 0;
}

// ---------- 小工具 ----------
const undoStack = [], redoStack = [];
function toast(m) { const t = $s("toast"); t.textContent = m; t.style.display = "block"; setTimeout(() => t.style.display = "none", 2600); }
function updateTitle() {
  const tag = dirty ? "● 未保存 · " : (pendingApply ? "◆ 草稿未导入双端 · " : "");
  document.title = tag + "北斗地图编辑器 · " + currentMap;
}
function markDirty() { dirty = true; updateTitle(); }
function setStatus(m) { const s = $s("status"); if (s) s.textContent = m; }
function setBanner(m) { const b = $s("banner"); if (!m) { b.style.display = "none"; return; } b.textContent = m; b.style.display = "block"; }
function W2S(x, y) { return [(x - view.x) * view.z, (y - view.y) * view.z]; }
function S2W(px, py) { return [px / view.z + view.x, py / view.z + view.y]; }
// 预览框内按游戏相机换算世界坐标, 框外按编辑主视图
function worldPosAt(px, py) {
  if (previewOn && pvFrameHit(px, py)) {
    const lay = previewLayout(), cam = previewCameraState();
    return [cam.camX + (px - lay.fx) / lay.scale, cam.camY + (py - lay.fy) / lay.scale];
  }
  return S2W(px, py);
}
// 渲染相机: 主视图=view; 游戏预览通道=夹紧相机 z=1 (rec=false 时拾取记录不重建)
let RCAM = { x: 0, y: 0, z: 1, rec: true };
function W2SC(x, y) { return [(x - RCAM.x) * RCAM.z, (y - RCAM.y) * RCAM.z]; }
function evPos(e) { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
function fields(entry) { const o = {}; for (const c of entry.children || []) o[c.name] = c.value; return o; }
function walk(node, fn) { fn(node); if (node.children) for (const c of node.children) walk(c, fn); }
function setField(entry, name, value, kind) {
  for (const c of entry.children || [])
    if (c.name === name) { c.value = kind === "int" ? Math.round(+value) : value; markDirty(); return; }
  entry.children.push({ kind: kind || "int", name, value: kind === "int" ? Math.round(+value) : value });
  markDirty();
}
// 可选字段写入 (支持"条目里原本没有该字段"时新增 / raw 为空时移除), 入历史可撤销/重做
function setFieldFlexible(entry, name, raw, kind) {
  if (!entry.children) entry.children = [];
  const oldC = entry.children.find(c => c.name === name);
  const existed = !!oldC;
  const oldValue = existed ? oldC.value : null;
  const s = String(raw ?? "").trim();
  let newValue = null;
  if (s !== "") {
    if (kind === "int") {
      const n = Math.round(+s);
      if (Number.isFinite(n)) newValue = n;
    } else newValue = s;
  }
  if (!existed && newValue === null) { renderBackPropsAfterFlexible(); return; }
  if (existed && newValue !== null && String(oldValue) === String(newValue)) { renderBackPropsAfterFlexible(); return; }
  if (existed && newValue === null && oldValue === 0) { renderBackPropsAfterFlexible(); return; }  // 0 已等同缺省
  pushHistory({ type: "field", items: [{ entry, name, oldValue, existed, kind: kind || "int" }] });
  if (newValue === null) entry.children.splice(entry.children.indexOf(oldC), 1);
  else if (existed) oldC.value = newValue;
  else entry.children.push({ kind: kind || "int", name, value: newValue });
  markDirty();
  renderBackPropsAfterFlexible();
}
function renderBackPropsAfterFlexible() {
  if (sel && sel.entry) showProps();
  refreshLayerCounts(); renderLayerPanel(); draw();
}
// obj 放置目标层: 贴图区与导入素材区两个下拉联动, 记忆到 localStorage
function setObjTarget(v) {
  objTarget = String(Math.max(0, Math.min(7, Math.round(+v || 0))));
  localStorage.setItem("bd_obj_layer", objTarget);
  for (const id of ["objLayerSel", "impLayer"]) { const el = $s(id); if (el) el.value = objTarget; }
}
function fillLayerSelect(el) {
  if (!el) return;
  el.innerHTML = "";
  for (let i = 0; i < 8; i++) {
    const o = document.createElement("option");
    o.value = String(i); o.textContent = "层 " + i;
    el.appendChild(o);
  }
  el.value = objTarget;
  el.onchange = () => setObjTarget(el.value);
}
function drawable(im) { return im && im.complete && im.naturalWidth > 0 && im.naturalHeight > 0; }
// 草稿缩放: 只对导入素材 (acc1/custom) 有意义; 存为 sc=百分比, 导入双端时烘焙成真实像素
function scVal(entry) {
  const c = (entry.children || []).find(c => c.name === "sc");
  return c ? (+c.value || 100) : 100;
}
function setScVal(entry, v) {
  v = Math.max(5, Math.min(500, Math.round(+v || 100)));
  const c = (entry.children || []).find(c => c.name === "sc");
  if (c) c.value = v;
  else entry.children.push({ kind: "int", name: "sc", value: v });
}
function customObjSprite(f) {
  if (f.oS !== "acc1" || f.l0 !== "custom") return null;
  const rec = spriteFor("Obj_acc1", f.oS + "/" + f.l0 + "/" + f.l1 + "/" + f.l2);
  if (!rec) return null;
  const im = IMG["Obj_acc1/" + rec.png.replace(".png", "")];
  return drawable(im) ? { rec, im } : null;
}
// 旧版编辑器把 manifest 键的最后帧段拼进了 obj 条目的 l2 (如 "0/0"、"21/0"), 官方地图 l2 永远单段
// (帧是 <oS>/<l0>/<l1>/<l2> 节点内部子项) → 客户端按 l2 取到帧节点而非 obj 节点会崩 0x80004003。
// 载入时统一把带 "/" 的 l2 截成第一段 (对官方地图无影响: 官方 l2 从不含 "/")。
function normalizeObjL2() {
  let n = 0;
  for (const lay of (MAP && MAP.layers) || []) {
    const o = lay.obj; if (!o || !o.children) continue;
    for (const e of o.children) {
      const c2 = (e.children || []).find(c => c.name === "l2");
      if (c2 && String(c2.value ?? "").includes("/")) { c2.value = String(c2.value).split("/")[0]; n++; }
    }
  }
  const bk = MAP && MAP.sections && MAP.sections.back;
  if (bk && bk.children) for (const b of bk.children) {
    const fr = (b.children || []).find(c => c.name === "front");
    if (fr && String(fr.value) !== "0" && String(fr.value) !== "1") { fr.value = 0; n++; }   // 官方 front 只有 0/1
  }
  if (n) markDirty();
  return n;
}
function spriteFor(kind, ref) {
  const m = SPRITES[kind]; if (!m) return null;
  if (m[ref]) return m[ref];
  if (m[ref + "/0"]) return m[ref + "/0"];
  for (const k of Object.keys(m)) if (k.startsWith(ref + "/")) return m[k];
  return null;
}
// /api/export 后把整张 manifest 的图注册进 IMG (否则放置的元素不可见, v3 遗留问题)
function registerExportedSprites(dirName, manifest) {
  SPRITES[dirName] = manifest;
  for (const [k, rec] of Object.entries(manifest)) {
    const key = dirName + "/" + rec.png.replace(".png", "");
    if (!IMG[key]) {
      const im = new Image();
      im.src = "sprites/" + dirName + "/" + rec.png;
      IMG[key] = im;
    }
  }
}

// ---------- 图层系统 ----------
function getLayer(id) { return LAYERS.find(l => l.id === id); }
function isVis(id) { const l = getLayer(id); return !!(l && l.visible); }
function backEntries(front) {
  const back = MAP.sections && MAP.sections.back;
  if (!back) return [];
  return back.children.filter(e => {
    const f = fields(e);
    return (String(f.front) === "1") === (front === 1);
  });
}
// 遍历 foothold 有效节点 (有 x1 字段), 回调 (node, 含它的 children 数组)
function walkFhNodes(cb) {
  const fh = MAP.sections && MAP.sections.foothold; if (!fh) return;
  for (const page of fh.children || []) {
    for (const grp of page.children || []) {
      for (const node of grp.children || []) {
        const f = fields(node);
        if (f.x1 !== undefined) cb(node, grp.children, f);
      }
    }
  }
}
function refreshLayerCounts() {
  let tiles = 0, objs = 0;
  for (const lay of MAP.layers) {
    lay.objCount = lay.obj ? (lay.obj.children || []).length : 0;
    lay.tileCount = lay.tile ? (lay.tile.children || []).length : 0;
    tiles += lay.tileCount; objs += lay.objCount;
  }
  let fh = 0;
  walkFhNodes(() => fh++);
  const lr = MAP.sections && MAP.sections.ladderRope;
  const counts = {
    back: backEntries(0).length, front: backEntries(1).length,
    tile: tiles, obj: objs,
    life: (MAP.sections.life ? MAP.sections.life.children.length : 0),
    guide: fh + (lr ? lr.children.length : 0),
    portal: (MAP.sections.portal ? MAP.sections.portal.children.length : 0),
  };
  for (const l of LAYERS) l.count = counts[l.id] ?? 0;
  // 贴图筛选时, 层计数显示所选层的合计数量
  if (objFilterActive()) {
    const objLayer = LAYERS.find(l => l.id === "obj");
    if (objLayer) objLayer.count = MAP.layers
      .filter(l => objLayerFilter.indexOf(String(l.name)) >= 0)
      .reduce((sum, l) => sum + (l.objCount || 0), 0);
  }
}
function initLayerSystem() {
  LAYERS = LAYER_DEFS.map(d => ({ ...d, visible: true }));
  refreshLayerCounts();
  renderLayerPanel();
}
function renderLayerPanel() {
  const el = $s("layerList"); el.innerHTML = "";
  for (const l of LAYERS) {
    const row = document.createElement("div");
    row.className = "lrow" + (l.id === activeLayer ? " on" : "") + (l.visible ? "" : " hid");
    row.innerHTML = '<span class="eye">' + (l.visible ? "👁" : "🚫") + "</span>" +
      '<span class="nm">' + l.name + (l.id === activeLayer ? " ●" : "") + "</span>" +
      '<span class="ct">' + l.count + "</span>";
    row.onclick = () => { if (activeLayer !== l.id) { activeLayer = l.id; onActiveLayerChange(); } };
    row.querySelector(".eye").onclick = ev => { ev.stopPropagation(); l.visible = !l.visible; renderLayerPanel(); draw(); };
    el.appendChild(row);
    if (l.id === "obj") el.appendChild(buildObjFilterRow());
  }
}
// 贴图按地图层筛选 (可多选; 全不选=全部)
function buildObjFilterRow() {
  const sub = document.createElement("div"); sub.className = "lfrow";
  const lb = document.createElement("span"); lb.className = "lb"; lb.textContent = "显示(可多选)";
  sub.appendChild(lb);
  const mk = (val, label, title, on) => {
    const b = document.createElement("button");
    b.className = "lchip" + (on ? " on" : "");
    b.textContent = label; b.title = title;
    b.onclick = ev => { ev.stopPropagation(); toggleObjFilter(val); };
    sub.appendChild(b);
  };
  let total = 0;
  for (const lay of (MAP ? MAP.layers : [])) total += lay.objCount || 0;
  mk("all", "全部 " + total, "显示所有贴图", !objFilterActive());
  for (let i = 0; i < 8; i++) {
    const lay = MAP && MAP.layers.find(l => l.name === String(i));
    mk(String(i), String(i) + "·" + ((lay && lay.objCount) || 0), "显示/隐藏贴图 层" + i + " (可多选)",
      objLayerFilter.indexOf(String(i)) >= 0);
  }
  return sub;
}
function toggleObjFilter(val) {
  if (val === "all") objLayerFilter = [];
  else {
    const i = objLayerFilter.indexOf(val);
    if (i >= 0) objLayerFilter.splice(i, 1); else objLayerFilter.push(val);
    objLayerFilter.sort((a, b) => +a - +b);
    if (objLayerFilter.length >= 8) objLayerFilter = [];   // 全选 = 全部
  }
  saveObjFilter();
  sel = null; selBatch = []; $s("btnDel").disabled = true;
  $s("selPrev").style.display = "none";
  $s("props").innerHTML = '<div class="hint">筛选已切换 — 重新选择元素</div>';
  refreshLayerCounts(); renderLayerPanel(); draw();
  setStatus(objFilterActive() ? "贴图: 显示 层 " + objLayerFilter.join(",") : "贴图: 显示全部图层");
}
function onActiveLayerChange() {
  cancelPlace(); hideCtxMenu();
  setTool("select");
  refreshLayerCounts();
  renderLayerPanel();
  renderTools();
  renderAssetArea();
  draw();
}

// ---------- 数据加载 ----------
async function load() {
  try {
    setStatus("加载地图数据...");
    const [mapRes, manRes] = await Promise.all([
      fetch("/api/map?map=" + currentMap + "&t=" + Date.now()),
      fetch("/api/manifests.json?t=" + Date.now())
    ]);
    if (!mapRes.ok) throw new Error("map http " + mapRes.status);
    if (!manRes.ok) throw new Error("manifests http " + manRes.status);
    MAP = await mapRes.json(); SPRITES = await manRes.json();
    // 服务端随图下发的精灵集 (Tile/Back/Mob/Npc 按需自动导出) 合并进 SPRITES, 首次加载即可渲染
    if (MAP.sprites) for (const [k, m] of Object.entries(MAP.sprites)) SPRITES[k] = m;
    normalizeObjL2();   // 旧版编辑器写出的 l2="0/0" 等 (含帧号) 归一回单段, 避免进图崩 0x80004003
    mapEditable = MAP.editable !== false;
    updateMapBadge();
    // 预览分辨率默认 = 游戏客户端 config.ini 的实际分辨率 (北斗 1280x720)
    try {
      const cr = await fetchJSON("/api/client_res?t=" + Date.now());
      if (cr && cr.w > 0 && cr.h > 0) { previewRes = { w: +cr.w, h: +cr.h }; syncResSelect(); }
    } catch (e) { /* 后端旧版无此接口时沿用 1280x720 */ }
    computeMapCenter();
    loadHiddenBack(); renderBackLayerPanel();
    // 初始视角: 出生点 (第一个 sp 传送门) 优先, 否则取景范围左上; 并夹紧到游戏相机范围
    const sp = (MAP.sections.portal ? MAP.sections.portal.children : []).find(e => String(fields(e).pt) === "0");
    if (sp) {
      const f = fields(sp);
      view.x = f.x - cv.width / view.z / 2;
      view.y = f.y - cv.height / view.z / 2;
    } else { view.x = MAP_VR.left; view.y = MAP_VR.top; }
    view.x = Math.max(MAP_VR.left, Math.min(view.x, MAP_VR.right - cv.width / view.z));
    view.y = Math.max(MAP_VR.top, Math.min(view.y, MAP_VR.bottom - cv.height / view.z));
    // URL 可选初始视角 ?vx=400&vy=1900&vz=1.5 (便于精确复现/定位坐标)
    const qs = new URLSearchParams(location.search);
    if (qs.has("vz")) view.z = Math.max(0.15, Math.min(4, +qs.get("vz") || view.z));
    if (qs.has("vx")) view.x = +qs.get("vx") || 0;
    if (qs.has("vy")) view.y = +qs.get("vy") || 0;
    setStatus("MAP=" + MAP.layers.length + " 层, 精灵集=" + Object.keys(SPRITES).length + " — 加载图片...");
    initLayerSystem();
    refreshBgmUI();
    try { renderTools(); renderAssetArea(); renderImportedView(); } catch (pe) { setStatus("面板渲染异常: " + (pe.message || pe)); console.error(pe); }
    collectImages();
    requestAnimationFrame(animTick);
    draw();
    dirty = false; pendingApply = false; updateTitle();
    toast("地图已加载 — 激活层: " + getLayer(activeLayer).name);
  } catch (e) {
    setStatus("加载失败: " + (e.message || e));
    document.title = "LOADERR: " + (e.message || e);
  }
}
// 当前地图实际引用的精灵集 (启动只预载这些, 其余集合在素材库打开时按需注册)
function usedSpriteSets() {
  const used = new Set(["MapHelper"]);
  const cv2 = (e, n) => { for (const c of e.children || []) if (c.name === n) return c.value; return undefined; };
  for (const lay of MAP.layers) {
    const tS = lay.info ? cv2(lay.info, "tS") : undefined;
    if (tS) used.add("Tile_" + tS);
    for (const e of (lay.obj ? lay.obj.children : [])) { const v = cv2(e, "oS"); if (v !== undefined) used.add("Obj_" + v); }
  }
  for (const e of ((MAP.sections.back && MAP.sections.back.children) || [])) { const v = cv2(e, "bS"); if (v !== undefined) used.add("Back_" + v); }
  for (const e of ((MAP.sections.life && MAP.sections.life.children) || [])) {
    const t = cv2(e, "type"), id = cv2(e, "id");
    if (id !== undefined) used.add((t === "n" ? "Npc_" : "Mob_") + id);
  }
  return used;
}
function collectImages() {
  const urls = [];
  const used = usedSpriteSets();
  for (const [set, m] of Object.entries(SPRITES)) {
    if (!used.has(set)) continue;
    for (const [rel, rec] of Object.entries(m))
      urls.push(["sprites/" + set + "/" + rec.png, set + "/" + rec.png.replace(".png", "")]);
  }
  let done = 0, fail = 0;
  const total = urls.length;
  if (!total) { setStatus("就绪 (0 张精灵)"); return; }
  setStatus("图片 0/" + total);
  urls.forEach(([url, key]) => {
    const im = new Image();
    const fin = () => {
      done++;
      if (done % 200 === 0 || done === total) setStatus("图片 " + done + "/" + total + (fail ? " (失败" + fail + ")" : ""));
      if (done === total) { setStatus("就绪: " + total + " 张精灵" + (fail ? ", 失败 " + fail : "")); draw(); }
    };
    im.onload = fin;
    im.onerror = () => {
      fail++;
      if (im.dataset.retry === undefined) { im.dataset.retry = "1"; setTimeout(() => { im.src = url + "?r=" + Date.now(); }, 400); return; }
      if (IMG[key] === im) delete IMG[key];
      fin();
    };
    im.src = url; IMG[key] = im;
  });
}

// ---------- 拾取记录 (每次 draw 重建, pick 用最新) ----------
let DRAWS = { obj: [], tile: [], life: [], portal: [], back: [] };
// world 记录: {entry, list, layer, x, y, w, h}   back 记录(屏幕px): {entry, list, front, sx, sy, w, h}

// ---------- 渲染 ----------
function draw() {
  ctx.clearRect(0, 0, cv.width, cv.height);
  const g = ctx.createLinearGradient(0, 0, 0, cv.height);
  g.addColorStop(0, "#7cc0f0"); g.addColorStop(1, "#bfe3ff");
  ctx.fillStyle = g; ctx.fillRect(0, 0, cv.width, cv.height);
  if (!MAP) return;
  RCAM = { x: view.x, y: view.y, z: view.z, rec: true };
  DRAWS = { obj: [], tile: [], life: [], portal: [], back: [] };
  if (isVis("back")) drawBacks(0);
  drawMapObjects(true);
  if (isVis("front")) drawBacks(1);
  if (isVis("life")) drawLife();
  if (isVis("portal")) drawPortals();
  if (isVis("guide")) drawGuide();
  drawRectSel(); drawSelBox();
  if (previewOn) drawGamePreview();
  if (showCenterAnchor) drawCenterAnchor();
  const lay = getLayer(activeLayer);
  ctx.fillStyle = "rgba(0,0,0,.55)"; ctx.fillRect(8, cv.height - 26, 430, 20);
  ctx.fillStyle = "#cfe6ff"; ctx.font = "12px monospace";
  ctx.fillText("层:" + (lay ? lay.name : "?") + (objFilterActive() ? "(贴图仅层" + objLayerFilter.join(",") + ")" : "") +
    " 视图:(" + Math.round(view.x) + "," + Math.round(view.y) + ") z=" +
    view.z.toFixed(2) + " 动画:" + animSpeed.toFixed(1) + "x", 12, cv.height - 12);
}

// 游戏视野预览: 取景框内按游戏相机重绘, 相机夹紧到 MAP_VR — 与客户端一致
// 取景框按所选分辨率等比缩放显示 (画布放得下、可自由拖动); 框内按下拖动, 双击复位
let PV = null;   // 预览通道激活标记 {w,h,scale} — drawOneBack 据此用预览分辨率半宽/覆盖范围
function previewLayout() {
  // 铺满画布: 等比缩放取景框至画布可容纳的最大尺寸 (上限 2x, 避免离谱放大)
  const scale = Math.min(cv.width / previewRes.w, cv.height / previewRes.h, 2);
  const fw = Math.round(previewRes.w * scale), fh = Math.round(previewRes.h * scale);
  const fx = previewPos ? previewPos.x : Math.round((cv.width - fw) / 2);
  const fy = previewPos ? previewPos.y : Math.round((cv.height - fh) / 2);
  return { fx, fy, fw, fh, scale };
}
// 预览相机: 取景框中心世界坐标 → 夹紧到 MAP_VR (相机视口 = 所选分辨率游戏像素, 与客户端一致)
function previewCameraState() {
  const lay = previewLayout();
  const { fx, fy, fw, fh, scale } = lay;
  const cwx = view.x + (fx + fw / 2) / view.z, cwy = view.y + (fy + fh / 2) / view.z;
  const camX = Math.max(MAP_VR.left, Math.min(cwx - previewRes.w / 2, MAP_VR.right - previewRes.w));
  const camY = Math.max(MAP_VR.top, Math.min(cwy - previewRes.h / 2, MAP_VR.bottom - previewRes.h));
  return Object.assign({ camX, camY }, lay);
}
function drawGamePreview() {
  const { fx, fy, fw, fh, scale, camX, camY } = previewCameraState();
  // 框外压暗
  ctx.fillStyle = "rgba(10,14,22,.5)";
  ctx.fillRect(0, 0, cv.width, fy);
  ctx.fillRect(0, fy + fh, cv.width, cv.height - fy - fh);
  ctx.fillRect(0, fy, fx, fh);
  ctx.fillRect(fx + fw, fy, cv.width - fx - fw, fh);
  // 框内: 平移到框原点 + 等比缩放, 虚拟屏幕 = 所选分辨率 (忽略图层显隐 = 模拟真实游戏)
  ctx.save();
  ctx.beginPath(); ctx.rect(fx, fy, fw, fh); ctx.clip();
  ctx.translate(fx, fy);
  ctx.scale(scale, scale);
  RCAM = { x: camX, y: camY, z: 1, rec: false };
  PV = { w: previewRes.w, h: previewRes.h, scale };
  // 天空底色按虚拟分辨率铺满 (不能被主视图画布的渐变干扰)
  const sg = ctx.createLinearGradient(0, 0, 0, PV.h);
  sg.addColorStop(0, "#7cc0f0"); sg.addColorStop(1, "#bfe3ff");
  ctx.fillStyle = sg; ctx.fillRect(0, 0, PV.w, PV.h);
  drawBacks(0);
  drawMapObjects(false);
  drawBacks(1);
  drawLife();
  drawPortals();
  PV = null;
  ctx.restore();
  RCAM = { x: view.x, y: view.y, z: view.z, rec: true };
  // 边框 + 说明
  ctx.strokeStyle = "#ffd76e"; ctx.lineWidth = 2; ctx.strokeRect(fx, fy, fw, fh);
  const label = "游戏视野 " + previewRes.w + "×" + previewRes.h + " (显示 " + Math.round(scale * 100) + "%)" +
    " · 相机(" + Math.round(camX) + "," + Math.round(camY) + ") 已夹紧 · 拖动移动 · 双击复位";
  ctx.fillStyle = "rgba(0,0,0,.55)"; ctx.fillRect(fx + 8, fy + 8, ctx.measureText(label).width + 18, 20);
  ctx.fillStyle = "#ffe9b0"; ctx.font = "12px monospace";
  ctx.fillText(label, fx + 14, fy + 22);
  if (showCenterAnchor) {
    // 游戏视野内的视差中心投影 (世界坐标 → 预览屏幕坐标)
    const cx = (MAP_CENTER.x - camX) * scale + fx, cy = (MAP_CENTER.y - camY) * scale + fy;
    if (cx >= fx && cx <= fx + fw && cy >= fy && cy <= fy + fh) {
      ctx.save();
      ctx.strokeStyle = "#ff5fa8"; ctx.lineWidth = 1.5; ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.moveTo(cx - 9, cy); ctx.lineTo(cx + 9, cy); ctx.moveTo(cx, cy - 9); ctx.lineTo(cx, cy + 9); ctx.stroke();
      ctx.setLineDash([]); ctx.beginPath(); ctx.arc(cx, cy, 4, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = "#ff5fa8"; ctx.font = "11px monospace";
      ctx.fillText("视差中心", cx + 7, cy - 6);
      ctx.restore();
    }
  }
}

// 中心锚点: 固定在世界坐标 MAP_CENTER 的十字基准, 便于定位所有元素 (仅界面辅助, 不写入 WZ)
function drawCenterAnchor() {
  const [cx, cy] = W2S(MAP_CENTER.x, MAP_CENTER.y);
  const W = cv.width, H = cv.height;
  ctx.save();
  ctx.strokeStyle = "rgba(255,95,168,.55)"; ctx.lineWidth = 1; ctx.setLineDash([6, 5]);
  ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, H); ctx.moveTo(0, cy); ctx.lineTo(W, cy); ctx.stroke();
  ctx.setLineDash([]);
  const mx = Math.max(12, Math.min(W - 12, cx)), my = Math.max(12, Math.min(H - 12, cy));
  const off = cx < 0 || cx > W || cy < 0 || cy > H;
  const arrow = off ? (cx < 0 ? (cy < 0 ? "↖" : cy > H ? "↙" : "←") : cx > W ? (cy < 0 ? "↗" : cy > H ? "↘" : "→") : (cy < 0 ? "↑" : "↓")) : "";
  ctx.strokeStyle = "#ff5fa8"; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(mx, my, 8, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.arc(mx, my, 2.5, 0, Math.PI * 2); ctx.fillStyle = "#ff5fa8"; ctx.fill();
  ctx.beginPath(); ctx.moveTo(mx - 15, my); ctx.lineTo(mx - 10, my); ctx.moveTo(mx + 10, my); ctx.lineTo(mx + 15, my);
  ctx.moveTo(mx, my - 15); ctx.lineTo(mx, my - 10); ctx.moveTo(mx, my + 10); ctx.lineTo(mx, my + 15); ctx.stroke();
  const txt = (arrow ? arrow + " " : "") + "中心锚点 (" + MAP_CENTER.x + ", " + MAP_CENTER.y + ")";
  ctx.font = "11px monospace";
  const tw = ctx.measureText(txt).width + 10;
  const lx = mx + 12 + tw > W ? mx - tw - 12 : mx + 12;
  const ly = my + 20 > H ? my - 10 : my + 18;
  ctx.fillStyle = "rgba(20,16,26,.75)"; ctx.fillRect(lx, ly, tw, 16);
  ctx.fillStyle = "#ffb4d6"; ctx.fillText(txt, lx + 5, ly + 12);
  ctx.restore();
}

// 背景渲染: 屏幕锚点 + rx/ry 视差, type 决定平铺轴 (与 MapleLib BackgroundType 一致)
//  type 0=单张 1=横平铺 2=纵平铺 3=双轴平铺 4=横滚动+横平铺 5=纵滚动+纵平铺 6/7=滚动+双轴平铺
//  ani=0 → 静态 back/<no>; ani>0 → 动画组 ani/<ani-1>; a=透明度 f=翻转 cx/cy=平铺间距
// 背景层显隐 (仅主视图 UI 辅助, 按地图持久化; 游戏视野预览始终渲染全部层以还原客户端)
let hiddenBack = new Set();
function hiddenBackKey() { return "bd_hidden_back_" + currentMap; }
function loadHiddenBack() {
  hiddenBack = new Set();
  try {
    const v = localStorage.getItem(hiddenBackKey());
    if (v) for (const s of v.split(",")) if (s !== "") hiddenBack.add(+s);
  } catch (e) { /* ignore */ }
}
function saveHiddenBack() {
  try { localStorage.setItem(hiddenBackKey(), [...hiddenBack].join(",")); } catch (e) { /* ignore */ }
}
function renderBackLayerPanel() {
  const wrap = $s("backLayerList"), info = $s("backLayerInfo");
  const back = MAP && MAP.sections && MAP.sections.back;
  if (!wrap || !back) return;
  wrap.innerHTML = "";
  back.children.forEach((e, idx) => {
    const f = fields(e);
    const off = hiddenBack.has(idx);
    const row = document.createElement("div");
    row.className = "drow";
    row.style.cssText = "cursor:pointer;font:11px/1.3 monospace;" + (off ? "opacity:.45" : "");
    const tag = (f.bS || "?") + "/" + (f.no ?? "?");
    const meta = "r(" + (f.rx || 0) + "," + (f.ry || 0) + ") t" + (f.type || 0) + (String(f.front) === "1" ? " 前" : "");
    row.innerHTML = '<span style="width:14px;text-align:center">' + (off ? "○" : "●") +
      '</span><span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + tag + " " + meta + '">' +
      idx + ". " + tag + ' <span class="hint">' + meta + "</span></span>";
    row.onclick = () => {
      if (hiddenBack.has(idx)) hiddenBack.delete(idx); else hiddenBack.add(idx);
      saveHiddenBack(); renderBackLayerPanel(); draw();
    };
    wrap.appendChild(row);
  });
  if (info) info.textContent = back.children.length + " 层 · 隐藏 " + hiddenBack.size;
}
function drawBacks(front) {
  const back = MAP.sections && MAP.sections.back; if (!back) return;
  back.children.forEach((e, idx) => {
    const f = fields(e);
    if ((String(f.front) === "1") !== (front === 1)) return;
    if (f.bS === undefined) return;
    if (!PV && hiddenBack.has(idx)) return;   // 主视图可逐层隐藏; 游戏视野永远全绘
    drawOneBack(e, f, front);
  });
}
// 背景渲染: v83 客户端 draw_layer 逆向公式 (HaCreator/MapleLib 源码核对)
//  X = rx*(camX-地图中心+400)/100 + (x-origin.x) + 400    [屏幕空间, 视口基准 800x600]
//  type: 0=单张 1=横平铺(cx) 2=纵平铺(cy) 3=横+纵平铺
//        4=横向自动滚动(rx=速度, mod cx) 5=纵向滚动 6/7=滚动+双轴平铺
//  ani=0 → 静态 back/<no>; ani=1 → 动画组 ani/<no>; a=透明度 f=翻转
const GAME_HALF_W = 400, GAME_HALF_H = 300;
let MAP_CENTER = { x: 0, y: 0 };
// 地图取景范围 (客户端相机夹紧区间, miniMap 世界矩形): 相机永远不能出这个范围
let MAP_VR = { left: 0, top: 0, right: 4000, bottom: 1500 };
// 主视图背景的世界锚定相机 (取景范围中心对应的游戏相机左上角): 让主视图背景与游戏视野一致, 且中键拖动时仍固定于世界
let ANCHOR_CAM = { x: 0, y: 0 };
let CENTER_SOURCE = "legacy";   // "vr" | "legacy" | "manual"
let showCenterAnchor = localStorage.getItem("bd_show_center") !== "0";
let centerPickMode = false;
let previewOn = new URLSearchParams(location.search).get("preview") === "1";
let previewRes = { w: 1280, h: 720 };   // 默认对齐客户端 config.ini (加载时用 /api/client_res 覆盖)
let previewPos = null;   // 取景框左上角 (屏幕px); null = 画布居中
function centerOverrideKey(mapId) { return "bd_center_" + mapId; }
function getCenterOverride() {
  try {
    const v = localStorage.getItem(centerOverrideKey(currentMap));
    if (!v) return null;
    const p = v.split(",").map(Number);
    return p.length === 2 && p.every(Number.isFinite) ? { x: p[0], y: p[1] } : null;
  } catch (e) { return null; }
}
function setCenterOverride(x, y) {
  if (x === null || y === null) localStorage.removeItem(centerOverrideKey(currentMap));
  else localStorage.setItem(centerOverrideKey(currentMap), Math.round(x) + "," + Math.round(y));
  computeMapCenter();
  draw();
  refreshCenterUI();
}
function computeMapCenter() {
  // 相机取景范围 = 客户端读取的地图 info VR 字段 (VRLeft/VRTop/VRRight/VRBottom);
  // 缺失/非法时退回立足点包围盒, 再退回 obj/tile 内容包围盒 (仅用于编辑器取景/相机夹紧)。
  // MAP_CENTER (背景视差中心) 与 MAP_VR 分离:
  //   - 有 VR → 取 VR 中心 (与官方新图一致, miniMap.centerX/Y 通常也等于它)
  //   - 无 VR (老式地图, 如 670000200) → (0,0): v83 客户端 info 读不到 VR 时视差中心默认为原点。
  //     绝不能用 miniMap.centerX/centerY (该图 -928 已失效) 或立足点包围盒中心 (1817) 替代:
  //     用 670000200 的游戏截图按 1.5x 反推相机 (608,1994) 逐像素标定, 森林带在 (0,0) 误差 19.7,
  //     (630,1817) 会因 ry*误差 把松林/田野/海面带整体上移数百像素形成悬浮带与假海面。
  //   - 用户可在「中心锚点」面板手动锚定覆盖, 便于逐元素定位。
  let minX = 1e15, minY = 1e15, maxX = -1e15, maxY = -1e15, any = false;
  walkFhNodes((node, list, f) => {
    any = true;
    minX = Math.min(minX, f.x1, f.x2); maxX = Math.max(maxX, f.x1, f.x2);
    minY = Math.min(minY, f.y1, f.y2); maxY = Math.max(maxY, f.y1, f.y2);
  });
  if (!any) {
    const eat = (x, y) => { if (x === undefined || y === undefined || isNaN(+x)) return; any = true;
      minX = Math.min(minX, +x); maxX = Math.max(maxX, +x); minY = Math.min(minY, +y); maxY = Math.max(maxY, +y); };
    for (const lay of MAP.layers) {
      for (const e of (lay.obj ? lay.obj.children : [])) { const f = fields(e); eat(f.x, f.y); }
      for (const e of (lay.tile ? lay.tile.children : [])) { const f = fields(e); eat(f.x, f.y); }
    }
  }
  if (!any) { MAP_CENTER = { x: 400, y: 300 }; MAP_VR = { left: 0, top: 0, right: 800, bottom: 600 }; return; }
  MAP_VR = { left: minX, top: minY, right: maxX, bottom: maxY };
  const info = MAP.sections && MAP.sections.info;
  const iv = n => { for (const c of (info ? info.children || [] : [])) if (c.name === n) return +c.value; return NaN; };
  const vrl = iv("VRLeft"), vrt = iv("VRTop"), vrr = iv("VRRight"), vrb = iv("VRBottom");
  const hasVR = [vrl, vrt, vrr, vrb].every(Number.isFinite) && vrr > vrl && vrb > vrt;
  if (hasVR) MAP_VR = { left: vrl, top: vrt, right: vrr, bottom: vrb };
  const ov = getCenterOverride();
  if (ov) { MAP_CENTER = ov; CENTER_SOURCE = "manual"; }
  else if (hasVR) { MAP_CENTER = { x: Math.round((vrl + vrr) / 2), y: Math.round((vrt + vrb) / 2) }; CENTER_SOURCE = "vr"; }
  else { MAP_CENTER = { x: 0, y: 0 }; CENTER_SOURCE = "legacy"; }
  // 主视图锚定相机: 取景范围内可容纳当前分辨率的相机中心 (默认居中), 换算成相机左上角
  const halfW = previewRes.w / 2, halfH = previewRes.h / 2;
  const clampCam = (c, lo, hi) => lo > hi ? (lo + hi) / 2 : Math.max(lo, Math.min(c, hi));
  const anchorCx = clampCam(MAP_CENTER.x, MAP_VR.left + halfW, MAP_VR.right - halfW);
  const anchorCy = clampCam(MAP_CENTER.y, MAP_VR.top + halfH, MAP_VR.bottom - halfH);
  ANCHOR_CAM = { x: anchorCx - halfW, y: anchorCy - halfH };
  refreshCenterUI();
}
function refreshCenterUI() {
  const xi = $s("centerX"), yi = $s("centerY"), info = $s("centerInfo"), hint = $s("centerHint");
  if (!xi || !yi) return;
  xi.value = MAP_CENTER.x; yi.value = MAP_CENTER.y;
  const src = CENTER_SOURCE === "vr" ? "info VR 中心" : CENTER_SOURCE === "manual" ? "手动锚定" : "旧图默认 (0,0)";
  if (info) info.textContent = "(" + MAP_CENTER.x + ", " + MAP_CENTER.y + ") · " + src;
  if (hint) hint.textContent = "当前视差中心 " + src +
    "；十字锚点固定在世界坐标 (" + MAP_CENTER.x + ", " + MAP_CENTER.y + ")，可作为所有元素的定位基准。点「画布点选」后点击画布重新锚定（仅本机界面，不修改 WZ）。";
  const tb = $s("btnCenterToggle");
  if (tb) { tb.textContent = showCenterAnchor ? "显示锚点 ✓" : "显示锚点"; tb.className = showCenterAnchor ? "on" : "off"; }
  const pb = $s("btnCenterPick");
  if (pb) { pb.textContent = centerPickMode ? "🎯 点击画布..." : "🎯 画布点选"; pb.className = centerPickMode ? "green" : "gray"; }
}
// 预览分辨率下拉同步 (客户端分辨率可能不在预设列表里 → 动态加一项)
function syncResSelect() {
  const sel = $s("pvRes"); if (!sel) return;
  const v = previewRes.w + "x" + previewRes.h;
  if (![...sel.options].some(o => o.value === v)) {
    const o = document.createElement("option");
    o.value = v; o.textContent = previewRes.w + "×" + previewRes.h + " (客户端)";
    sel.appendChild(o);
  }
  sel.value = v;
}
function backAniFrames(setName, no) {
  const m = SPRITES["Back_" + setName]; if (!m) return null;
  const frames = [];
  let i = 0;
  while (true) {
    const rec = m[setName + "/ani/" + no + "/" + i];
    if (!rec) break;
    frames.push(rec); i++;
  }
  return frames.length ? frames : null;
}
function drawOneBack(e, f, front) {
  const set = f.bS;
  const m = SPRITES["Back_" + set]; if (!m) return;
  let rec = null;
  if (+f.ani === 1) {
    const frames = backAniFrames(set, f.no ?? 0);
    if (frames) rec = frames[animFrameIndex(frames.map(r => r.delay || ANIM_DEFAULT_MS))];
  }
  if (!rec) rec = m[set + "/back/" + (f.no ?? 0)];
  if (!rec) return;
  const im = IMG["Back_" + set + "/" + rec.png.replace(".png", "")];
  if (!drawable(im)) return;
  const w = im.naturalWidth, h = im.naturalHeight;
  const fx = (+f.x || 0) - (rec.origin ? rec.origin[0] : 0);
  const fy = (+f.y || 0) - (rec.origin ? rec.origin[1] : 0);
  // 半屏基准: 预览通道=所选游戏分辨率, 主视图=同一分辨率 (与客户端/预览一致)
  const halfW = PV ? PV.w / 2 : previewRes.w / 2;
  const halfH = PV ? PV.h / 2 : previewRes.h / 2;
  const rx = +f.rx || 0, ry = +f.ry || 0;
  const type = +f.type || 0;
  const cx = (+f.cx || 0) || w;
  const cy = (+f.cy || 0) || h;
  const alpha = Math.max(0, Math.min(1, (+f.a ?? 255) / 255));
  const flip = String(f.f) === "1";
  // 预览通道: 虚拟游戏像素坐标 (ctx 已 translate+scale), 相机=RCAM → 与客户端 draw_layer 完全一致
  // 主视图: 背景锚定在世界坐标 (参考相机 0,0), 再经 W2S 跟随编辑相机平移/缩放 → 中键拖动时一起动
  let baseX, baseY, z, coverX0, coverY0, coverW, coverH, toScreen;
  if (PV) {
    baseX = rx * (RCAM.x - MAP_CENTER.x + halfW) / 100 + fx + halfW;
    baseY = ry * (RCAM.y - MAP_CENTER.y + halfH) / 100 + fy + halfH;
    z = 1; coverX0 = 0; coverY0 = 0; coverW = PV.w; coverH = PV.h;
    toScreen = (x, y) => [x, y];
  } else {
    // 主视图: 世界锚定在 ANCHOR_CAM 对应的游戏相机下 (背景屏幕坐标 + 相机左上角 = 世界坐标),
    // 再经 W2S 跟随编辑相机平移/缩放 → 中键拖动时一起动, 且与游戏视野背景位置一致
    baseX = ANCHOR_CAM.x + rx * (ANCHOR_CAM.x - MAP_CENTER.x + halfW) / 100 + fx + halfW;
    baseY = ANCHOR_CAM.y + ry * (ANCHOR_CAM.y - MAP_CENTER.y + halfH) / 100 + fy + halfH;
    z = view.z; coverX0 = view.x; coverY0 = view.y;
    coverW = cv.width / z; coverH = cv.height / z;
    toScreen = W2S;
  }
  ctx.save();
  ctx.globalAlpha = alpha;
  const blit = (ux, uy) => {
    // 注意: 必须用分数坐标绘制。若对 sx/sy 取整而 dw=w*z 是分数 (缩放≠整数倍),
    // 相邻平铺拷贝之间会留 0.2~0.4px 缝隙露出画布底色 → 整屏出现等间距竖/横细线。
    // 分数坐标下相邻拷贝共享精确边界 (sxp_k + w*z == sxp_{k+1}), 无缝。
    const [sxp, syp] = toScreen(ux, uy);
    const dw = w * z, dh = h * z;
    if (flip) { ctx.save(); ctx.translate(sxp + dw, syp); ctx.scale(-1, 1); ctx.drawImage(im, 0, 0, dw, dh); ctx.restore(); }
    else ctx.drawImage(im, sxp, syp, dw, dh);
  };
  const mod = (v, m2) => ((v % m2) + m2) % m2;
  const drawHCopies = (x0, y0) => {
    const relX = x0 - coverX0;
    const first = Math.ceil(((-w + 1) - relX) / cx), last = Math.floor(((coverW - 1) - relX) / cx);
    for (let k = first; k <= last; k++) blit(x0 + k * cx, y0);
  };
  const drawVCopies = (x0, y0) => {
    const relY = y0 - coverY0;
    const first = Math.ceil(((-h + 1) - relY) / cy), last = Math.floor(((coverH - 1) - relY) / cy);
    for (let k = first; k <= last; k++) blit(x0, y0 + k * cy);
  };
  const drawHVCopies = (x0, y0) => {
    const relX = x0 - coverX0, relY = y0 - coverY0;
    const kx0 = Math.ceil(((-w + 1) - relX) / cx), kx1 = Math.floor(((coverW - 1) - relX) / cx);
    const ky0 = Math.ceil(((-h + 1) - relY) / cy), ky1 = Math.floor(((coverH - 1) - relY) / cy);
    for (let k = kx0; k <= kx1; k++) for (let j = ky0; j <= ky1; j++) blit(x0 + k * cx, y0 + j * cy);
  };
  let x0 = baseX, y0 = baseY;
  if (type === 4 || type === 6) x0 += mod(rx * animClock / 200, cx);   // 自动滚动 (速度=rx)
  else if (type === 5 || type === 7) y0 += mod(ry * animClock / 200, cy);
  if (type === 1 || type === 4) drawHCopies(x0, y0);
  else if (type === 2 || type === 5) drawVCopies(x0, y0);
  else if (type === 3 || type === 6 || type === 7) drawHVCopies(x0, y0);
  else blit(x0, y0);
  if (RCAM.rec) {   // 主视图拾取记录 (画布像素矩形, 第一份拷贝)
    const [sx0, sy0] = toScreen(x0, y0);
    DRAWS.back.push({ entry: e, front, sx: sx0, sy: sy0, w: w * z, h: h * z });
  }
  ctx.restore();
}

// 按需把某个精灵集 (如 Tile_dayDesert) 的全部 PNG 载入 IMG。
// 加载地图时 collectImages 只预载"当时"被引用的集合; 后来新放置地块/换材质/载入草稿引入的新集合必须按需补载, 否则 drawTiles 找不到图不显示。
function ensureSpriteSetLoaded(kind) {
  const m = SPRITES[kind]; if (!m) return;
  for (const [, rec] of Object.entries(m)) {
    const key = kind + "/" + rec.png.replace(".png", "");
    if (IMG[key]) continue;
    const im = new Image();
    im.onload = () => draw();
    im.onerror = () => {
      if (im.dataset.retry === undefined) { im.dataset.retry = "1"; setTimeout(() => { im.src = "sprites/" + kind + "/" + rec.png + "?r=" + Date.now(); }, 400); return; }
      if (IMG[key] === im) delete IMG[key];
    };
    im.src = "sprites/" + kind + "/" + rec.png;
    IMG[key] = im;
  }
}
function objFramesFor(kind, base) {
  const m = SPRITES[kind]; if (!m) return null;
  const frames = [];
  let i = 0;
  while (true) {
    const k = base + "/" + i;
    if (m[k]) { frames.push(m[k]); i++; } else break;
  }
  return frames.length > 1 ? frames : null;
}
// 客户端层叠顺序: back(front=0) → 层 0..7 (层内按 z) → back(front=1) → life → portal
// 关键: 必须按层交错绘制 tile 与 obj, 不能先画完所有 tile 再画所有 obj — 否则低层地形会盖住高层物件。
// 层内 z: obj 用条目 z (通常 7..11); tile 用 Tile/*.img 素材 z (通常 ≤0) + 1000,
// 使地板边缘压住装饰物底部 (与客户端及 HaCreator/GM 客户端一致)。
function drawMapObjects(respectVis) {
  const showTile = !respectVis || isVis("tile");
  const showObj = !respectVis || isVis("obj");
  if (!showTile && !showObj) return;
  const items = [];
  for (const lay of MAP.layers) {
    const li = +lay.name || 0;
    let idx = 0;
    if (showTile && lay.tile) {
      const info = lay.info && lay.info.children ? lay.info.children.find(c => c.name === "tS") : null;
      const ts = info ? info.value : null;
      if (ts) {
        const kind = "Tile_" + ts;
        ensureSpriteSetLoaded(kind);
        for (const e of lay.tile.children) {
          const f = fields(e);
          const rec = spriteFor(kind, ts + "/" + f.u + "/" + f.no);
          if (rec) {
            const im = IMG[kind + "/" + rec.png.replace(".png", "")];
            if (drawable(im)) items.push({ li, z: (+rec.z || 0) + 1000, seq: idx++, kind: "tile", lay, list: lay.tile.children, e, f, rec, im, scf: 1 });
          }
        }
      }
    }
    if (showObj && objLayerShown(lay.name) && lay.obj) {
      for (const e of lay.obj.children) {
        const f = fields(e);
        const kind = "Obj_" + f.oS;
        const base = f.oS + "/" + f.l0 + "/" + f.l1 + "/" + f.l2;
        const animFrames = objFramesFor(kind, base);
        let rec, im;
        if (animFrames) {
          rec = animFrames[animFrameIndex(animFrames.map(r => r.delay || ANIM_DEFAULT_MS))];
          im = IMG[kind + "/" + rec.png.replace(".png", "")];
        } else {
          rec = spriteFor(kind, base);
          if (rec) im = IMG[kind + "/" + rec.png.replace(".png", "")];
        }
        if (drawable(im)) items.push({ li, z: +f.z || 0, seq: idx++, kind: "obj", lay, list: lay.obj.children, e, f, rec, im, scf: scVal(e) / 100 });
      }
    }
  }
  items.sort((a, b) => a.li - b.li || a.z - b.z || a.seq - b.seq);
  for (const d of items) {
    const { lay, list, e, f, rec, im, scf } = d;
    const ox = (rec.origin ? rec.origin[0] : 0) * scf, oy = (rec.origin ? rec.origin[1] : 0) * scf;
    const w = im.naturalWidth * scf, h = im.naturalHeight * scf;
    const [sx, sy] = W2SC(f.x - ox, f.y - oy);
    if (d.kind === "obj" && f.f) {
      ctx.save(); ctx.translate(sx + w * RCAM.z, sy); ctx.scale(-RCAM.z, RCAM.z);
      ctx.drawImage(im, 0, 0, w, h); ctx.restore();
    } else ctx.drawImage(im, sx, sy, w * RCAM.z, h * RCAM.z);
    if (RCAM.rec) DRAWS[d.kind].push({ entry: e, list, layer: lay, x: f.x - ox, y: f.y - oy, w, h });
  }
}

function drawGuide() {
  const fh = MAP.sections && MAP.sections.foothold;
  if (fh) {
    ctx.strokeStyle = "rgba(255,90,90,.85)"; ctx.lineWidth = 1.5;
    walk(fh, n => {
      if (n.kind !== "sub") return;
      const f = fields(n);
      if (f.x1 === undefined) return;
      const [ax, ay] = W2S(f.x1, f.y1), [bx, by] = W2S(f.x2, f.y2);
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
    });
  }
  const lr = MAP.sections && MAP.sections.ladderRope;
  if (lr) for (const e of lr.children) {
    const f = fields(e);
    if (f.x === undefined || f.y1 === undefined || f.y2 === undefined) continue;
    const [sx, sy1] = W2S(f.x, f.y1);
    const [, sy2] = W2S(f.x, f.y2);
    const isRope = String(f.l) === "0";
    if (isRope) { ctx.strokeStyle = "#ffd34d"; ctx.lineWidth = 2.5; }
    else { ctx.strokeStyle = "#c98544"; ctx.lineWidth = 5; }
    ctx.beginPath(); ctx.moveTo(sx, sy1); ctx.lineTo(sx, sy2); ctx.stroke();
    if (!isRope) {
      ctx.lineWidth = 1.5;
      const step = Math.max(8, 12 * view.z);
      for (let y = sy1; y < sy2; y += step) {
        ctx.beginPath(); ctx.moveTo(sx - 6 * view.z, y); ctx.lineTo(sx + 6 * view.z, y); ctx.stroke();
      }
    }
    ctx.fillStyle = "#ffec9c"; ctx.font = "10px monospace";
    ctx.fillText((isRope ? "绳" : "梯") + " x=" + f.x, sx + 6, sy1 + 10);
  }
}

function drawLife() {
  const life = MAP.sections && MAP.sections.life; if (!life) return;
  for (const e of life.children) {
    const f = fields(e);
    if (f.x === undefined) continue;
    // 客户端行为: life 以 cy (脚底 foothold y) 作为 origin 落点
    const footY = (f.cy !== undefined && f.cy !== null && f.cy !== "") ? +f.cy : +f.y;
    const [sx, sy] = W2SC(f.x, footY);
    const isNpc = f.type === "n";
    const kind = (isNpc ? "Npc_" : "Mob_") + f.id;
    const m = SPRITES[kind];
    let rec = null, im = null;
    if (m) {
      // stand 优先; 无 stand (飞行怪等) 时取首个有帧的动作, 避免只在地图上留占位圆点
      const byAnim = {};
      for (const k of Object.keys(m)) {
        if (!k.startsWith(f.id + "/")) continue;
        const seg = k.slice(f.id.length + 1).split("/");
        if (seg.length < 2) continue;
        (byAnim[seg[0]] = byAnim[seg[0]] || []).push([+seg[1] || 0, m[k]]);
      }
      let frames = null;
      for (const a of ["stand", "move", "fly", "jump"]) {
        if (byAnim[a]) { frames = byAnim[a]; break; }
      }
      if (!frames) {
        const firstAnim = Object.keys(byAnim).sort()[0];
        if (firstAnim) frames = byAnim[firstAnim];
      }
      if (frames) {
        frames = frames.sort((a, b) => a[0] - b[0]).map(x => x[1]);
        rec = frames[animFrameIndex(frames.map(r => r.delay || ANIM_DEFAULT_MS))];
        im = IMG[kind + "/" + rec.png.replace(".png", "")];
      }
    }
    let w = 0, h = 0;
    if (rec && drawable(im)) {
      const ox = rec.origin ? rec.origin[0] : 0, oy = rec.origin ? rec.origin[1] : 0;
      w = im.naturalWidth; h = im.naturalHeight;
      ctx.drawImage(im, sx - ox * RCAM.z, sy - oy * RCAM.z, w * RCAM.z, h * RCAM.z);
    } else {
      w = h = 20;
      ctx.fillStyle = isNpc ? "rgba(120,255,120,.5)" : "rgba(255,150,60,.5)";
      ctx.beginPath(); ctx.arc(sx, sy, 9 * RCAM.z, 0, 7); ctx.fill();
    }
    if (!PV) {   // 编辑器标注: 游戏视野预览里不画 (与客户端画面一致)
      ctx.fillStyle = isNpc ? "#9f9" : "#fdb"; ctx.font = "10px system-ui";
      ctx.fillText((isNpc ? "NPC " : "") + f.id, sx + 8, sy - 4);
      ctx.strokeStyle = "rgba(120,255,120,.7)"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(sx - 4, sy); ctx.lineTo(sx + 4, sy); ctx.stroke();
    }
    const ox2 = rec && rec.origin ? rec.origin[0] : 0, oy2 = rec && rec.origin ? rec.origin[1] : 0;
    if (RCAM.rec) DRAWS.life.push({ entry: e, list: life.children, x: f.x - ox2, y: footY - oy2, w, h });
  }
}

function drawPortals() {
  const p = MAP.sections && MAP.sections.portal; if (!p) return;
  for (const e of p.children) {
    const f = fields(e);
    if (f.x === undefined) continue;
    const [sx, sy] = W2SC(f.x, f.y);
    let im = null;
    for (const cand of ["portal/game/" + f.pt + "/0", "portal/game/" + f.pt, "portal/editor/" + f.pt]) {
      const r = spriteFor("MapHelper", cand);
      if (r) { im = IMG["MapHelper/" + r.png.replace(".png", "")]; break; }
    }
    let w = 24, h = 24;
    if (drawable(im)) {
      w = im.naturalWidth; h = im.naturalHeight;
      ctx.drawImage(im, sx - w * RCAM.z / 2, sy - h * RCAM.z / 2, w * RCAM.z, h * RCAM.z);
    } else {
      ctx.fillStyle = f.pt === 1 ? "rgba(100,180,255,.6)" : "rgba(255,255,100,.4)";
      ctx.beginPath(); ctx.arc(sx, sy, 11 * RCAM.z, 0, 7); ctx.fill();
    }
    if (!PV) {   // 编辑器标注: 预览不画
      ctx.fillStyle = "#ffe"; ctx.font = "10px monospace";
      ctx.fillText(f.pn + "(" + f.pt + ")", sx + 12, sy - 6);
    }
    if (RCAM.rec) DRAWS.portal.push({ entry: e, list: p.children, x: f.x - w / 2, y: f.y - h / 2, w, h });
  }
}

function drawRectSel() {
  if (!dragRect) return;
  const [ax, ay] = W2S(Math.min(dragRect.x0, dragRect.x1), Math.min(dragRect.y0, dragRect.y1));
  const w = Math.abs(dragRect.x1 - dragRect.x0) * view.z, h = Math.abs(dragRect.y1 - dragRect.y0) * view.z;
  ctx.fillStyle = "rgba(80,160,255,.15)"; ctx.fillRect(ax, ay, w, h);
  ctx.strokeStyle = "#50a0ff"; ctx.lineWidth = 1.5; ctx.strokeRect(ax, ay, w, h);
  ctx.fillStyle = "#a8d4ff"; ctx.font = "12px monospace";
  if (drag && drag.mode === "tilebox")
    ctx.fillText("框选铺地板 (松开生成整片地板)", ax + 4, ay - 5);
  else
    ctx.fillText("框选 " + selBatch.length + " 个 (限" + getLayer(activeLayer).name + "层)", ax + 4, ay - 5);
}

function backRectOf(f) {
  // 与主视图 drawOneBack 相同的世界锚定公式 → 画布像素矩形
  const set = f.bS;
  const m = SPRITES["Back_" + set]; if (!m) return null;
  let rec = m[set + "/back/" + (f.no ?? 0)];
  if (+f.ani === 1) {
    const frames = backAniFrames(set, f.no ?? 0);
    if (frames) rec = frames[0];
  }
  if (!rec) return null;
  const im = IMG["Back_" + set + "/" + rec.png.replace(".png", "")];
  if (!drawable(im)) return null;
  const halfW = previewRes.w / 2, halfH = previewRes.h / 2;
  const wx0 = ANCHOR_CAM.x + (+f.rx || 0) * (ANCHOR_CAM.x - MAP_CENTER.x + halfW) / 100 + (+f.x || 0) - (rec.origin ? rec.origin[0] : 0) + halfW;
  const wy0 = ANCHOR_CAM.y + (+f.ry || 0) * (ANCHOR_CAM.y - MAP_CENTER.y + halfH) / 100 + (+f.y || 0) - (rec.origin ? rec.origin[1] : 0) + halfH;
  const [sx, sy] = W2S(wx0, wy0);
  return { sx, sy, w: im.naturalWidth * view.z, h: im.naturalHeight * view.z };
}
function drawSelBox() {
  ctx.strokeStyle = "#ffd76e"; ctx.lineWidth = 2;
  const boxWorld = f => {
    if (f.x === undefined) return;
    const [sx, sy] = W2S(f.x, f.y);
    ctx.strokeRect(sx - 12 * view.z, sy - 12 * view.z, 24 * view.z, 24 * view.z);
  };
  const boxBack = f => {
    const r = backRectOf(f); if (!r) return;
    ctx.strokeRect(r.sx, r.sy, r.w, r.h);
  };
  const entries = [];
  if (sel && sel.entry) entries.push(sel);
  for (const b of selBatch) entries.push(b);
  for (const h of entries) {
    const f = fields(h.entry);
    if (h.type === "back" || h.type === "front") { if (f.x !== undefined) boxBack(f); }
    else if (h.type === "guide-fh" && f.x1 !== undefined) {
      const [ax, ay] = W2S(f.x1, f.y1), [bx, by] = W2S(f.x2, f.y2);
      ctx.strokeRect(Math.min(ax, bx) - 3, Math.min(ay, by) - 3, Math.abs(bx - ax) + 6, Math.abs(by - ay) + 6);
    } else if (h.type === "guide-lr" && f.x !== undefined) {
      const [sx, sy1] = W2S(f.x, Math.min(f.y1, f.y2));
      ctx.strokeRect(sx - 8, sy1 - 4, 16, Math.abs(f.y2 - f.y1) * view.z + 8);
    } else boxWorld(f);
  }
}

// ---------- 拾取 ----------
function pickRects(list, wx, wy, type) {
  const out = [];
  for (const d of list) out.push(d);
  for (let i = out.length - 1; i >= 0; i--) {
    const d = out[i];
    if (wx >= d.x - 4 && wx <= d.x + d.w + 4 && wy >= d.y - 4 && wy <= d.y + d.h + 4)
      return { type, list: d.list, idx: d.list.indexOf(d.entry), entry: d.entry, layer: d.layer };
  }
  return null;
}
function pickBack(wx, wy, front) {
  const [sx, sy] = W2S(wx, wy);
  for (let i = DRAWS.back.length - 1; i >= 0; i--) {
    const d = DRAWS.back[i];
    if (d.front !== front) continue;
    if (sx >= d.sx - 4 && sx <= d.sx + d.w + 4 && sy >= d.sy - 4 && sy <= d.sy + d.h + 4) {
      const back = MAP.sections.back;
      return { type: front === 1 ? "front" : "back", list: back.children, idx: back.children.indexOf(d.entry), entry: d.entry };
    }
  }
  return null;
}
function pickGuide(wx, wy) {
  let best = null, bestList = null, bestD = 10;
  walkFhNodes((node, list, f) => {
    const x1 = f.x1, y1 = f.y1, x2 = f.x2, y2 = f.y2;
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy || 1;
    let t = ((wx - x1) * dx + (wy - y1) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const px = x1 + t * dx, py = y1 + t * dy;
    const d = Math.hypot(wx - px, wy - py);
    if (d < bestD) { bestD = d; best = node; bestList = list; }
  });
  if (best) return { type: "guide-fh", list: bestList, idx: bestList.indexOf(best), entry: best };
  const lr = MAP.sections && MAP.sections.ladderRope;
  if (lr) for (let i = lr.children.length - 1; i >= 0; i--) {
    const e = lr.children[i];
    const f = fields(e);
    if (f.x === undefined) continue;
    if (Math.abs(wx - f.x) < 10 && wy >= Math.min(f.y1, f.y2) - 4 && wy <= Math.max(f.y1, f.y2) + 4)
      return { type: "guide-lr", list: lr.children, idx: i, entry: e };
  }
  return null;
}
function pick(wx, wy) {
  if (!MAP) return null;
  const lay = getLayer(activeLayer);
  if (!lay || !lay.visible) { setStatus("当前层已隐藏 — 先点亮 👁 才能编辑"); return null; }
  switch (activeLayer) {
    case "back": return pickBack(wx, wy, 0);
    case "front": return pickBack(wx, wy, 1);
    case "tile": return pickRects(DRAWS.tile, wx, wy, "tile");
    case "obj": return pickRects(DRAWS.obj, wx, wy, "obj");
    case "life": return pickRects(DRAWS.life, wx, wy, "life");
    case "portal": return pickRects(DRAWS.portal, wx, wy, "portal");
    case "guide": return pickGuide(wx, wy);
  }
  return null;
}

// ---------- 选择 / 属性 ----------
function select(hit) {
  sel = hit; selBatch = [];
  $s("btnDel").disabled = false;
  showProps(); 
}
// 背景素材尺寸 (用于 cx/cy 缺省提示与平铺间距默认值); 未加载/找不到时返回 null
function backSpriteDims(f) {
  if (f.bS === undefined) return null;
  const kind = "Back_" + f.bS;
  let rec = null;
  if (+f.ani === 1) { const fr = backAniFrames(f.bS, f.no ?? 0); if (fr) rec = fr[0]; }
  if (!rec && SPRITES[kind]) rec = SPRITES[kind][f.bS + "/back/" + (f.no ?? 0)];
  if (!rec) return null;
  const im = IMG[kind + "/" + rec.png.replace(".png", "")];
  return drawable(im) ? { w: im.naturalWidth, h: im.naturalHeight } : null;
}
function showProps() {
  const wrap = sel && sel.entry;
  const prev = $s("selPrev");
  if (!wrap) { prev.style.display = "none"; return; }
  const f = fields(wrap);
  let html = '<div class="hint">' + sel.type + " · " + wrap.name + "</div>";
  if ((sel.type === "obj" || sel.type === "tile") && sel.layer) {
    html += '<div class="row"><label>地图层</label><select id="selLayerSel" style="flex:1">';
    for (let i = 0; i < 8; i++)
      html += '<option value="' + i + '"' + (String(i) === String(sel.layer.name) ? " selected" : "") + ">层 " + i + "</option>";
    html += '</select><span class="hint" style="margin-left:4px">改层=移动</span></div>';
  }
  const presentBackFields = new Set((wrap.children || []).map(c => c.name));
  for (const c of wrap.children || []) {
    if (c.kind === "sub" || c.name === "sc") continue;
    html += '<div class="row"><label>' + c.name + '</label><input data-f="' + c.name + '" data-k="' + c.kind + '" value="' + String(c.value ?? "").replace(/"/g, "&quot;") + '"></div>';
  }
  // 背景/前景: cx/cy 可能不在条目里 (自制条目常缺), 始终提供输入; 留空/0 = 默认素材宽/高
  if (sel.type === "back" || sel.type === "front") {
    const dims = backSpriteDims(f);
    for (const nm of ["cx", "cy"]) {
      if (presentBackFields.has(nm)) continue;
      const def = dims ? (nm === "cx" ? dims.w : dims.h) : null;
      html += '<div class="row"><label>' + nm + '</label><input data-f="' + nm + '" data-k="int" data-opt="1" value="" placeholder="留空=自动' + (def ? " (" + def + "px)" : (nm === "cx" ? "素材宽" : "素材高")) + '"></div>';
    }
  }
  if (sel.type === "obj" && f.oS === "acc1" && f.l0 === "custom") {
    const sc = scVal(wrap);
    const spr = customObjSprite(f);
    html += '<div class="row"><label>缩放%</label><input id="scRange" type="range" min="5" max="300" step="1" value="' + sc + '" style="flex:1;min-width:0"><input id="scNum" type="number" min="5" max="500" step="1" value="' + sc + '" style="width:54px;flex:0 0 54px"></div>';
    html += '<div class="hint" id="scInfo">' + (spr ?
      "原始 " + spr.im.naturalWidth + "×" + spr.im.naturalHeight + " → " + Math.round(spr.im.naturalWidth * sc / 100) + "×" + Math.round(spr.im.naturalHeight * sc / 100) : "") +
      " · 编辑器草稿缩放；点“导入双端”时烘焙成真实像素</div>";
  }
  if ((sel.type === "back" || sel.type === "front") && MAP && MAP.sections && MAP.sections.back) {
    const view = zViewList(wrap, { type: sel.type, list: MAP.sections.back.children, entry: wrap });
    const zi = view.indexOf(wrap);
    html += '<div class="row"><label>层序</label><input id="zIndexInput" type="number" min="0" max="' + Math.max(0, view.length - 1) + '" value="' + (zi >= 0 ? zi : 0) + '" style="width:64px"><span class="hint" style="margin-left:4px">0=最底 · 共 ' + view.length + ' 层 (越大越靠上)</span></div>';
  }
  if (sel.type === "back" || sel.type === "front")
    html += '<div class="hint">type: 0=单张 1=横平铺 2=纵平铺 3=横+纵平铺 4=横滚(云,rx=速度) 5=纵滚 6/7=滚+双轴铺<br>rx/ry=视差%(type0-3)或滚动速度(4-7) · cx/cy=平铺间距(留空/0=素材宽/高) · a=透明度 · f=翻转 · ani=1→动画组ani/&lt;no&gt;</div>';
  if (sel.type === "life")
    html += '<div class="hint">cy=脚底y(自动吸附fh) · 移动后自动更新</div>';
  $s("props").innerHTML = html;
  $s("props").querySelectorAll("input[data-f]").forEach(inp => {
    inp.onchange = () => {
      const name = inp.dataset.f;
      const type = sel.type;
      // 背景/前景 cx/cy: 支持条目里原本没有该字段时新增, 清空/0 时移除 (走可撤销的灵活字段写入)
      if ((type === "back" || type === "front") && (name === "cx" || name === "cy")) {
        const raw = String(inp.value).trim();
        setFieldFlexible(sel.entry, name, (raw === "" || +raw === 0) ? "" : raw, "int");
        return;
      }
      const old = fields(sel.entry)[name];
      pushHistory({ type: "field", items: [{ entry: sel.entry, name, oldValue: old }] });
      setField(sel.entry, name, inp.value, inp.dataset.k);
      refreshLayerCounts(); renderLayerPanel(); draw();
    };
  });
  const zIdxInp = $s("zIndexInput");
  if (zIdxInp) zIdxInp.onchange = () => reorderEntry(wrap, Math.round(+zIdxInp.value));
  const rng = $s("scRange"), num = $s("scNum");
  if (rng) {
    const oldSc = scVal(wrap);
    const refreshInfo = () => {
      const el = $s("scInfo"), spr = customObjSprite(fields(wrap)), v = scVal(wrap);
      if (el && spr) el.textContent = "原始 " + spr.im.naturalWidth + "×" + spr.im.naturalHeight + " → " +
        Math.round(spr.im.naturalWidth * v / 100) + "×" + Math.round(spr.im.naturalHeight * v / 100) +
        " · 编辑器草稿缩放；点“导入双端”时烘焙成真实像素";
    };
    const applySc = v => {
      setScVal(wrap, v);
      const vv = scVal(wrap);
      rng.value = Math.min(+rng.max, vv);
      num.value = vv;
      refreshInfo(); draw();
    };
    rng.oninput = () => applySc(rng.value);
    num.oninput = () => applySc(num.value);
    const commitSc = () => {
      const cur = scVal(wrap);
      if (cur !== oldSc) { pushHistory({ type: "field", items: [{ entry: wrap, name: "sc", oldValue: oldSc }] }); markDirty(); }
    };
    rng.onchange = commitSc; num.onchange = commitSc;
  }
  const laySel = $s("selLayerSel");
  if (laySel) laySel.onchange = () => moveSelToLayer(laySel.value);
  drawSelPreview(wrap, sel.type, f);
}
function drawSelPreview(entry, type, f) {
  const prev = $s("selPrev");
  const pctx = prev.getContext("2d");
  pctx.clearRect(0, 0, prev.width, prev.height);
  let rec = null, im = null, kind = null;
  if ((type === "obj") && f.oS !== undefined) {
    kind = "Obj_" + f.oS;
    rec = spriteFor(kind, f.oS + "/" + f.l0 + "/" + f.l1 + "/" + f.l2);
    if (rec) im = IMG[kind + "/" + rec.png.replace(".png", "")];
  } else if (type === "tile" && f.u !== undefined) {
    const lay = sel.layer || MAP.layers[0];
    const info = lay.info && lay.info.children ? lay.info.children.find(c => c.name === "tS") : null;
    const ts = info ? info.value : null;
    if (ts) {
      kind = "Tile_" + ts;
      rec = spriteFor(kind, ts + "/" + f.u + "/" + f.no);
      if (rec) im = IMG[kind + "/" + rec.png.replace(".png", "")];
    }
  } else if ((type === "back" || type === "front") && f.bS !== undefined) {
    kind = "Back_" + f.bS;
    const aniN = +f.ani || 0;
    if (aniN > 0) {
      const frames = backAniFrames(f.bS, aniN - 1);
      if (frames) rec = frames[0];
    }
    if (!rec) rec = SPRITES[kind] ? SPRITES[kind][f.bS + "/back/" + (f.no ?? 0)] : null;
    if (rec) im = IMG[kind + "/" + rec.png.replace(".png", "")];
  } else if (type === "life") {
    kind = (f.type === "n" ? "Npc_" : "Mob_") + f.id;
    rec = spriteFor(kind, f.id + "/stand/0") || spriteFor(kind, f.id + "/stand");
    if (rec) im = IMG[kind + "/" + rec.png.replace(".png", "")];
  } else if (type === "portal") {
    const r = spriteFor("MapHelper", "portal/game/" + f.pt + "/0") || spriteFor("MapHelper", "portal/game/" + f.pt);
    if (r) { rec = r; im = IMG["MapHelper/" + r.png.replace(".png", "")]; }
  }
  if (!drawable(im)) { prev.style.display = "none"; return; }
  prev.style.display = "";
  const scf = type === "obj" ? scVal(entry) / 100 : 1;
  const w = im.naturalWidth * scf, h = im.naturalHeight * scf;
  const scale = Math.min((prev.width - 8) / w, (prev.height - 8) / h, 3);
  pctx.imageSmoothingEnabled = false;
  pctx.drawImage(im, (prev.width - w * scale) / 2, (prev.height - h * scale) / 2, w * scale, h * scale);
}
function delSel() {
  const items = selBatch.length ? selBatch.map(b => ({ list: b.list, idx: b.idx, entry: b.entry }))
    : (sel ? [{ list: sel.list, idx: sel.list.indexOf(sel.entry), entry: sel.entry }] : []);
  if (!items.length || items[0].idx < 0) return;
  for (const it of items) { const i = it.list.indexOf(it.entry); if (i >= 0) it.list.splice(i, 1); }
  pushHistory({ type: "del", items });
  selBatch = []; sel = null;
  $s("btnDel").disabled = true;
  $s("selPrev").style.display = "none";
  $s("props").innerHTML = '<div class="hint">已删除</div>';
  refreshLayerCounts(); renderLayerPanel();
  markDirty(); draw();
}

// 把选中条目移动到另一张地图层 (obj/tile 容器), 带撤销
function moveSelToLayer(targetName) {
  if (!sel || !sel.entry || !sel.layer) return;
  const sec = sel.type === "tile" ? "tile" : (sel.type === "obj" ? "obj" : null);
  if (!sec) return;
  const fromLay = sel.layer;
  const toLay = MAP.layers.find(l => String(l.name) === String(targetName));
  if (!toLay || toLay === fromLay) return;
  const fromList = fromLay[sec] && fromLay[sec].children;
  if (!fromList) return;
  const fromIdx = fromList.indexOf(sel.entry);
  if (fromIdx < 0) return;
  let tsWarn = false;
  if (sec === "tile") {
    const tsOf = lay => { const c = lay.info && lay.info.children ? lay.info.children.find(x => x.name === "tS") : null; return c ? c.value : null; };
    tsWarn = tsOf(fromLay) !== tsOf(toLay);
  }
  const oldName = sel.entry.name;
  fromList.splice(fromIdx, 1);
  const cont = ensureContainer(toLay, sec);
  const newName = nextEntryName(cont.children);
  sel.entry.name = newName;
  cont.children.push(sel.entry);
  pushHistory({ type: "movelayer", entry: sel.entry, fromList, toList: cont.children, fromIdx, oldName, newName });
  const upd = h => { h.layer = toLay; h.list = cont.children; h.idx = cont.children.length - 1; };
  upd(sel);
  for (const b of selBatch) if (b.entry === sel.entry) upd(b);
  // 目标层被筛选隐藏时自动切回全部, 否则元素会看起来消失
  let switched = false;
  if (objFilterActive() && objLayerFilter.indexOf(String(targetName)) < 0) {
    objLayerFilter.push(String(targetName));
    objLayerFilter.sort((a, b) => +a - +b);
    if (objLayerFilter.length >= 8) objLayerFilter = [];
    saveObjFilter(); switched = true;
  }
  refreshLayerCounts(); renderLayerPanel(); showProps(); draw();
  toast("已移到 层 " + targetName + (tsWarn ? " · 注意目标层 tS 不同, 瓷砖外观可能变化" : "") + (switched ? " (目标层已加入贴图筛选)" : ""));
}

// ---------- 复制 / 粘贴 (Ctrl+C / Ctrl+V / Ctrl+X) ----------
// 定位条目所在容器 (obj/tile 需带地图层, back/life/portal/ladderRope/foothold 各归其容器)
function locateEntry(entry) {
  if (!entry) return null;
  for (const lay of MAP.layers) {
    for (const sec of ["obj", "tile"]) {
      const c = lay[sec];
      if (c && c.children && c.children.indexOf(entry) >= 0)
        return { type: sec, layerName: lay.name, list: c.children, entry };
    }
  }
  const back = MAP.sections.back;
  if (back && back.children.indexOf(entry) >= 0)
    return { type: String(fields(entry).front) === "1" ? "front" : "back", list: back.children, entry };
  for (const s of ["life", "portal"]) {
    const c = MAP.sections[s];
    if (c && c.children && c.children.indexOf(entry) >= 0) return { type: s, list: c.children, entry };
  }
  const lr = MAP.sections.ladderRope;
  if (lr && lr.children && lr.children.indexOf(entry) >= 0) return { type: "guide-lr", list: lr.children, entry };
  let res = null;
  walkFhNodes((n, list) => { if (n === entry) res = { type: "guide-fh", list, entry }; });
  return res;
}
// 直接改字段值 (不触发 markDirty/吸附, 供粘贴等批量构造用)
function setFieldVal(entry, name, value) {
  const isStr = typeof value === "string";
  for (const c of entry.children || [])
    if (c.name === name) {
      if (c.kind === "string" || isStr) c.value = String(value);
      else c.value = Math.round(+value);
      return;
    }
  entry.children.push({ kind: isStr ? "string" : "int", name, value: isStr ? value : Math.round(+value) });
}
function copySel() {
  const src = [];
  if (selBatch.length) {
    for (const b of selBatch) { const loc = locateEntry(b.entry); if (loc) src.push(loc); }
  } else if (sel && sel.entry) {
    const loc = locateEntry(sel.entry); if (loc) src.push(loc);
  }
  if (!src.length) { toast("没有选中可复制的元素"); return; }
  clipboard = {
    items: src.map(l => ({ type: l.type, layerName: l.layerName, entry: JSON.parse(JSON.stringify(l.entry)) })),
    count: 0
  };
  toast("已复制 " + clipboard.items.length + " 个元素 (Ctrl+V 粘贴)");
}
function pasteClip() {
  if (!MAP) return;
  if (!clipboard || !clipboard.items.length) { toast("剪贴板为空 — 先选中元素按 Ctrl+C"); return; }
  const off = 20 * (++clipboard.count);   // 第 1 次粘贴 +20px, 以后每次再多 20px (不吸附, 精确偏移)
  const added = [], records = [];
  for (const item of clipboard.items) {
    const e = JSON.parse(JSON.stringify(item.entry));
    const f0 = fields(e);
    const type = item.type;
    if (type === "obj" || type === "tile") {
      let layer = MAP.layers.find(l => String(l.name) === String(item.layerName));
      if (!layer) layer = MAP.layers.find(l => String(l.name) === String(type === "obj" ? objTarget : tileTarget)) || MAP.layers.find(l => l.name === "0") || MAP.layers[0];
      if (!layer) continue;
      const cont = ensureContainer(layer, type);
      if (f0.x !== undefined) setFieldVal(e, "x", (+f0.x || 0) + off);
      if (f0.y !== undefined) setFieldVal(e, "y", (+f0.y || 0) + off);
      e.name = nextEntryName(cont.children);
      cont.children.push(e);
      records.push({ type, list: cont.children, idx: cont.children.length - 1, entry: e, layer });
    } else if (type === "back" || type === "front") {
      const bk = MAP.sections.back; if (!bk) continue;
      setFieldVal(e, "x", (+f0.x || 0) + off);
      setFieldVal(e, "y", (+f0.y || 0) + off);
      e.name = nextEntryName(bk.children);
      bk.children.push(e);
      records.push({ type, list: bk.children, idx: bk.children.length - 1, entry: e });
    } else if (type === "life" || type === "portal") {
      const sec = MAP.sections[type]; if (!sec) continue;
      for (const k of ["x", "y", "cy", "rx0", "rx1"]) if (f0[k] !== undefined) setFieldVal(e, k, (+f0[k] || 0) + off);
      e.name = nextEntryName(sec.children);
      if (type === "portal") {   // 传送门名 pn 不可重复, 重新生成
        const pName = e.name;
        let pn = "sp" + (+pName + 1);
        const used = new Set(sec.children.map(x => (fields(x).pn || "").trim()));
        let k = 1;
        while (used.has(pn)) pn = "sp" + (+pName + 1) + "_" + (k++);
        setFieldVal(e, "pn", pn);
      }
      sec.children.push(e);
      records.push({ type, list: sec.children, idx: sec.children.length - 1, entry: e });
    } else if (type === "guide-fh") {
      const fh = MAP.sections.foothold; if (!fh || !fh.children.length) continue;
      const page = fh.children[0];
      const grp = page.children[page.children.length - 1];
      if (!grp) continue;
      for (const k of ["x1", "y1", "x2", "y2"]) if (f0[k] !== undefined) setFieldVal(e, k, (+f0[k] || 0) + off);
      let maxn = 0;
      for (const g of page.children) for (const n of (g.children || [])) maxn = Math.max(maxn, +n.name || 0);
      e.name = String(maxn + 1);
      grp.children.push(e);
      records.push({ type: "guide-fh", list: grp.children, idx: grp.children.length - 1, entry: e });
    } else if (type === "guide-lr") {
      const lr = MAP.sections.ladderRope; if (!lr) continue;
      for (const k of ["x", "y1", "y2"]) if (f0[k] !== undefined) setFieldVal(e, k, (+f0[k] || 0) + off);
      e.name = nextEntryName(lr.children, 1);
      lr.children.push(e);
      records.push({ type: "guide-lr", list: lr.children, idx: lr.children.length - 1, entry: e });
    } else continue;
    added.push({ list: records[records.length - 1].list, entry: e });
  }
  if (!added.length) { toast("粘贴失败: 找不到目标容器"); return; }
  pushHistory({ type: "add", items: added });
  sel = null; selBatch = [];
  if (records.length === 1) select(records[0]);
  else {
    selBatch = records;
    sel = { type: "batch", entry: null };
    $s("btnDel").disabled = false;
    $s("selPrev").style.display = "none";
    $s("props").innerHTML = '<div class="hint">已粘贴 ' + records.length + ' 个元素 — 可整体拖动 / DEL 删除 / Ctrl+Z 撤销</div>';
  }
  refreshLayerCounts(); renderLayerPanel(); markDirty(); draw();
  toast("已粘贴 " + added.length + " 个元素 (+" + off + "px)");
}

// ---------- 撤销系统 ----------
function pushHistory(op) { undoStack.push(op); if (undoStack.length > 120) undoStack.shift(); redoStack.length = 0; markDirty(); }
function applyFields(entry, fmap) { for (const [k, v] of Object.entries(fmap)) if (v !== undefined) setField(entry, k, v, "int"); }
// 字段撤销/重做的单条切换: 普通字段=换值; 可选字段 existed=false 时"撤销新增=移除 / 重做新增=加回"
function toggleFieldOp(it) {
  const list = it.entry.children || (it.entry.children = []);
  const i = list.findIndex(c => c.name === it.name);
  if (i >= 0) {
    if (it.existed === false) { it.oldValue = list[i].value; list.splice(i, 1); it.existed = true; }
    else { const old = list[i].value; list[i].value = it.oldValue; list[i].kind = it.kind || list[i].kind; it.oldValue = old; }
  } else if (it.existed === true) {
    list.push({ kind: it.kind || (typeof it.oldValue === "string" ? "string" : "int"), name: it.name, value: it.oldValue });
    it.existed = false;
  }
}
// add 操作统一成 items: [{list, entry}] (单次放置与批量粘贴共用)
function addOpItems(op) { return op.items || [{ list: op.list, entry: op.entry }]; }
function undo() {
  const op = undoStack.pop();
  if (!op) { toast("没有可撤销的操作"); return; }
  if (op.type === "move") {
    for (const it of op.items) applyFields(it.entry, it.old);
    redoStack.push(op); toast("已撤销移动 (" + op.items.length + " 个)");
  } else if (op.type === "add") {
    const its = addOpItems(op);
    for (const it of its) { const i = it.list.indexOf(it.entry); if (i >= 0) it.list.splice(i, 1); }
    redoStack.push(op); toast(its.length > 1 ? "已撤销添加 (" + its.length + " 个)" : "已撤销添加");
  } else if (op.type === "del") {
    for (const it of op.items.slice().sort((a, b) => a.idx - b.idx))
      it.list.splice(Math.min(it.idx, it.list.length), 0, it.entry);   // 列表挂在每个条目上 (原先写成 op.list → 撤销删除必抛异常)
    redoStack.push(op); toast("已撤销删除");
  } else if (op.type === "field") {
    for (const it of op.items) toggleFieldOp(it);
    redoStack.push(op); toast("已撤销修改");
  } else if (op.type === "reorder") {
    moveEntryIndex(op.list, op.newIdx, op.oldIdx);
    redoStack.push(op); toast("已撤销层级调整");
  } else if (op.type === "movelayer") {
    const i = op.toList.indexOf(op.entry);
    if (i >= 0) op.toList.splice(i, 1);
    op.entry.name = op.oldName;
    op.fromList.splice(Math.min(Math.max(op.fromIdx, 0), op.fromList.length), 0, op.entry);
    sel = null; selBatch = []; $s("btnDel").disabled = true; $s("selPrev").style.display = "none";
    $s("props").innerHTML = '<div class="hint">已撤销图层移动</div>';
    redoStack.push(op); toast("已撤销图层移动");
  }
  refreshLayerCounts(); renderLayerPanel(); markDirty(); draw();
  syncSelAfterHistory();
}
function redo() {
  const op = redoStack.pop();
  if (!op) { toast("没有可重做的操作"); return; }
  if (op.type === "move") {
    for (const it of op.items) applyFields(it.entry, it.new);
    undoStack.push(op); toast("已重做移动");
  } else if (op.type === "add") {
    const its = addOpItems(op);
    for (const it of its) it.list.push(it.entry);
    undoStack.push(op); toast(its.length > 1 ? "已重做添加 (" + its.length + " 个)" : "已重做添加");
  } else if (op.type === "del") {
    for (const it of op.items) { const i = it.list.indexOf(it.entry); if (i >= 0) it.list.splice(i, 1); }   // 重做删除 = 再删一次 (原先是撤销分支的复制, 且 op.list 不存在)
    undoStack.push(op); toast("已重做删除");
  } else if (op.type === "field") {
    for (const it of op.items) toggleFieldOp(it);
    undoStack.push(op); toast("已重做修改");
  } else if (op.type === "reorder") {
    moveEntryIndex(op.list, op.oldIdx, op.newIdx);
    undoStack.push(op); toast("已重做层级调整");
  } else if (op.type === "movelayer") {
    const i = op.fromList.indexOf(op.entry);
    if (i >= 0) op.fromList.splice(i, 1);
    op.entry.name = op.newName;
    op.toList.push(op.entry);
    sel = null; selBatch = []; $s("btnDel").disabled = true; $s("selPrev").style.display = "none";
    $s("props").innerHTML = '<div class="hint">已重做图层移动</div>';
    undoStack.push(op); toast("已重做图层移动");
  }
  refreshLayerCounts(); renderLayerPanel(); markDirty(); draw();
  syncSelAfterHistory();
}
// 撤销/重做后同步选中态与属性面板 (否则面板停在旧值; 被撤销掉的条目若还被选中则取消选中)
function syncSelAfterHistory() {
  refreshBgmUI();
  selBatch = selBatch.filter(b => b.list && b.list.indexOf(b.entry) >= 0);
  if (sel && sel.entry && sel.list && sel.list.indexOf(sel.entry) < 0) {
    sel = null;
    $s("btnDel").disabled = selBatch.length === 0;
    $s("selPrev").style.display = "none";
    $s("props").innerHTML = '<div class="hint">选中的元素已随撤销/重做移除</div>';
    return;
  }
  if (sel && sel.entry) showProps();
}

// ---------- Z 序 / 层序 (背景、贴图、地板、生命、传送门、绳梯通用) ----------
// 背景: 同一 front 组 (0=背景 1=前景) 内按 back.children 顺序绘制, 越靠后越在上; 其它类型按所在容器列表顺序。
// 只改数组顺序, 保存草稿/导入双端时服务端按顺序重排编号并写回 img。
function zViewList(entry, loc) {
  if (loc.type === "back" || loc.type === "front") {
    const front = String(fields(entry).front) === "1";
    return loc.list.filter(e => (String(fields(e).front) === "1") === front);
  }
  return loc.list;
}
function moveEntryIndex(list, from, to) {
  from = Math.max(0, Math.min(list.length - 1, from));
  to = Math.max(0, Math.min(list.length - 1, to));
  if (from === to) return;
  const [e] = list.splice(from, 1);
  list.splice(to, 0, e);
}
// action: "top" 置顶 / "bottom" 置底 / "up" 上移一层(更靠上) / "down" 下移一层 / 数字=指定层序
function reorderEntry(entry, action) {
  const loc = locateEntry(entry);
  if (!loc) { toast("找不到该元素所在容器"); return false; }
  const raw = loc.list;
  const view = zViewList(entry, loc);
  const vi = view.indexOf(entry);
  if (vi < 0) return false;
  let ti;
  if (action === "top") ti = view.length - 1;
  else if (action === "bottom") ti = 0;
  else if (action === "up") ti = Math.min(view.length - 1, vi + 1);
  else if (action === "down") ti = Math.max(0, vi - 1);
  else ti = Math.max(0, Math.min(view.length - 1, Math.round(+action)));
  if (!Number.isFinite(ti) || ti === vi) {
    const label = { top: "已在最顶层", bottom: "已在最底层", up: "已在最顶层", down: "已在最底层" }[action] || "层序未变化";
    toast(label); return false;
  }
  const oldRawIdx = raw.indexOf(entry);
  const others = view.filter(e => e !== entry);
  raw.splice(oldRawIdx, 1);
  let newRawIdx;
  if (!others.length) newRawIdx = raw.length;
  else if (ti <= 0) newRawIdx = raw.indexOf(others[0]);
  else if (ti >= others.length) newRawIdx = raw.indexOf(others[others.length - 1]) + 1;
  else newRawIdx = raw.indexOf(others[ti]);
  raw.splice(newRawIdx, 0, entry);
  pushHistory({ type: "reorder", list: raw, entry, oldIdx: oldRawIdx, newIdx: newRawIdx });
  refreshLayerCounts(); renderLayerPanel();
  if (sel && sel.entry === entry) showProps();
  draw();
  const name = { top: "置于顶层", bottom: "置于底层", up: "上移一层", down: "下移一层" }[action] || ("层序 → " + ti);
  toast(name + " (" + loc.type + (loc.layerName !== undefined ? " 层" + loc.layerName : "") + ")");
  return true;
}
let ctxEntry = null;
function hideCtxMenu() {
  const m = $s("ctxMenu"); if (m) m.style.display = "none";
  ctxEntry = null;
}
function showCtxMenu(x, y, entry) {
  const m = $s("ctxMenu"); if (!m) return;
  ctxEntry = entry;
  const loc = locateEntry(entry);
  const view = loc ? zViewList(entry, loc) : null;
  const vi = view ? view.indexOf(entry) : -1;
  const atTop = !view || vi === view.length - 1, atBottom = !view || vi === 0;
  m.innerHTML = "";
  const add = (label, action, disabled) => {
    const b = document.createElement("div");
    b.className = "mi" + (disabled ? " dis" : "");
    b.textContent = label;
    if (!disabled) b.onclick = () => {
      const e = ctxEntry; hideCtxMenu();
      if (e) reorderEntry(e, action);
    };
    m.appendChild(b);
  };
  add("置于顶层", "top", atTop);
  add("上移一层", "up", atTop);
  add("下移一层", "down", atBottom);
  add("置于底层", "bottom", atBottom);
  m.style.display = "block";
  const r = m.getBoundingClientRect();
  m.style.left = Math.max(2, Math.min(x, innerWidth - r.width - 4)) + "px";
  m.style.top = Math.max(2, Math.min(y, innerHeight - r.height - 4)) + "px";
}

// ---------- 放置 ----------
function setPlaceMode(pm) {
  placeMode = pm;
  fhDraft = ropeDraft = null;
  if (pm.type === "tile" && tileBoxOn && activeLayer === "tile") {
    setBanner("🧱 框选铺地板: 在画布拖拽框选区域 (风格 " + pm.label + ") · ESC/右键=取消");
    setStatus("框选铺地板风格: " + pm.label);
  } else {
    setBanner("🎯 放置: " + pm.label + " — 单击画布放置 · Shift=连放 · ESC/右键=取消");
    setStatus("放置模式: " + pm.label);
  }
}
function cancelPlace() {
  placeMode = null; fhDraft = null; ropeDraft = null;
  hideCtxMenu();
  setBanner(null);
}
function ensureContainer(lay, kind) {
  if (!lay[kind]) lay[kind] = { kind: "sub", name: kind, children: [] };
  return lay[kind];
}
function targetLayer(idx, kind) {
  const lay = MAP.layers.find(l => l.name === String(idx));
  if (!lay) { toast("地图层 " + idx + " 不存在"); return null; }
  return lay;
}
// 新条目编号: 官方全线 0..n-1 连续 (ladderRope 是 1..n)。空容器首个条目必须得到起始号本身
// (旧实现 maxEntryNum(空)=0 再 +1 → 命名成 "1", 缺 "0" → 客户端取空节点 → 进图崩 0x80004003)
function nextEntryName(children, start = 0) {
  let mx = start - 1;
  for (const c of children) { const n = +c.name; if (Number.isFinite(n)) mx = Math.max(mx, n); }
  return String(mx + 1);
}

// ---------- 磁性吸附 (仅鼠标拖动/放置; 属性输入/粘贴不经过这里) ----------
function layerOfEntry(entry) {
  for (const lay of MAP.layers) {
    if (lay.obj && lay.obj.children.indexOf(entry) >= 0) return lay;
    if (lay.tile && lay.tile.children.indexOf(entry) >= 0) return lay;
  }
  return null;
}
// 元素世界包围盒 (用于对齐吸附): obj/tile/life/portal 取精灵 origin+尺寸; back 取主视图世界锚定位置
function worldBox(type, entry, f, layer) {
  const bad = () => ({ x: (+((f || {}).x) || 0) - 10, y: (+((f || {}).y) || 0) - 10, w: 20, h: 20 });
  if (!f) f = fields(entry);
  if (type === "obj") {
    const kind = "Obj_" + f.oS;
    const rec = spriteFor(kind, f.oS + "/" + f.l0 + "/" + f.l1 + "/" + f.l2);
    if (!rec) return bad();
    const im = IMG[kind + "/" + rec.png.replace(".png", "")];
    if (!drawable(im)) return bad();
    const sc = scVal(entry) / 100;
    const ox = (rec.origin ? rec.origin[0] : 0) * sc, oy = (rec.origin ? rec.origin[1] : 0) * sc;
    return { x: (+f.x || 0) - ox, y: (+f.y || 0) - oy, w: im.naturalWidth * sc, h: im.naturalHeight * sc };
  }
  if (type === "tile") {
    const inft = layer && layer.info && layer.info.children ? layer.info.children.find(c => c.name === "tS") : null;
    const ts = inft ? inft.value : null; if (!ts) return bad();
    const kind = "Tile_" + ts;
    const rec = spriteFor(kind, ts + "/" + f.u + "/" + f.no);
    if (!rec) return bad();
    const im = IMG[kind + "/" + rec.png.replace(".png", "")];
    if (!drawable(im)) return bad();
    const ox = rec.origin ? rec.origin[0] : 0, oy = rec.origin ? rec.origin[1] : 0;
    return { x: (+f.x || 0) - ox, y: (+f.y || 0) - oy, w: im.naturalWidth, h: im.naturalHeight };
  }
  if (type === "life") {
    const isNpc = f.type === "n";
    const kind = (isNpc ? "Npc_" : "Mob_") + f.id;
    const rec = spriteFor(kind, f.id + "/stand/0") || spriteFor(kind, f.id + "/stand");
    const footY = (f.cy !== undefined && f.cy !== null && f.cy !== "") ? +f.cy : +f.y;
    if (!rec) return { x: (+f.x || 0) - 10, y: footY - 20, w: 20, h: 20 };
    const im = IMG[kind + "/" + rec.png.replace(".png", "")];
    if (!drawable(im)) return { x: (+f.x || 0) - 10, y: footY - 20, w: 20, h: 20 };
    const ox = rec.origin ? rec.origin[0] : 0, oy = rec.origin ? rec.origin[1] : 0;
    return { x: (+f.x || 0) - ox, y: footY - oy, w: im.naturalWidth, h: im.naturalHeight };
  }
  if (type === "portal") {
    let w = 24, h = 24;
    for (const cand of ["portal/game/" + f.pt + "/0", "portal/game/" + f.pt, "portal/editor/" + f.pt]) {
      const r = spriteFor("MapHelper", cand);
      if (r) { const im = IMG["MapHelper/" + r.png.replace(".png", "")]; if (drawable(im)) { w = im.naturalWidth; h = im.naturalHeight; break; } }
    }
    return { x: (+f.x || 0) - w / 2, y: (+f.y || 0) - h / 2, w, h };
  }
  if (type === "back" || type === "front") {
    const set = f.bS; const m = SPRITES["Back_" + set]; if (!m) return bad();
    let rec = m[set + "/back/" + (f.no ?? 0)];
    if (+f.ani === 1) { const frames = backAniFrames(set, f.no ?? 0); if (frames) rec = frames[0]; }
    if (!rec) return bad();
    const im = IMG["Back_" + set + "/" + rec.png.replace(".png", "")];
    if (!drawable(im)) return bad();
    const halfW = previewRes.w / 2, halfH = previewRes.h / 2;
    const wx0 = ANCHOR_CAM.x + (+f.rx || 0) * (ANCHOR_CAM.x - MAP_CENTER.x + halfW) / 100 + (+f.x || 0) - (rec.origin ? rec.origin[0] : 0) + halfW;
    const wy0 = ANCHOR_CAM.y + (+f.ry || 0) * (ANCHOR_CAM.y - MAP_CENTER.y + halfH) / 100 + (+f.y || 0) - (rec.origin ? rec.origin[1] : 0) + halfH;
    return { x: wx0, y: wy0, w: im.naturalWidth, h: im.naturalHeight };
  }
  return bad();
}
// 收集附近同类元素的对齐目标线 (左/中/右, 上/中/下), obj/tile 额外加附近立足点水平线作 Y 目标
function collectSnapTargets(type, excludeEntries, nearBox) {
  const targets = [];
  const pad = 260;
  const near = b => b.x + b.w > nearBox.x - pad && b.x < nearBox.x + nearBox.w + pad &&
    b.y + b.h > nearBox.y - pad && b.y < nearBox.y + nearBox.h + pad;
  const addBox = b => { if (b) targets.push({ xs: [b.x, b.x + b.w / 2, b.x + b.w], ys: [b.y, b.y + b.h / 2, b.y + b.h] }); };
  if (type === "obj" || type === "tile") {
    for (const lay of MAP.layers) {
      if (type === "obj" && !objLayerShown(lay.name)) continue;
      const c = lay[type]; if (!c) continue;
      for (const en of c.children) {
        if (excludeEntries.has(en)) continue;
        const f = fields(en);
        if (f.x === undefined) continue;
        if (f.x < nearBox.x - 400 || f.x > nearBox.x + nearBox.w + 400 || f.y < nearBox.y - 400 || f.y > nearBox.y + nearBox.h + 400) continue;
        const b = worldBox(type, en, f, lay);
        if (near(b)) addBox(b);
      }
    }
    walkFhNodes((node, list, f) => {
      if (f.y1 !== f.y2) return;
      if (Math.max(f.x1, f.x2) < nearBox.x - 200 || Math.min(f.x1, f.x2) > nearBox.x + nearBox.w + 200) return;
      targets.push({ xs: [], ys: [f.y1] });
    });
  } else if (type === "life" || type === "portal") {
    const c = MAP.sections[type]; if (!c) return targets;
    for (const en of c.children) {
      if (excludeEntries.has(en)) continue;
      const f = fields(en);
      if (f.x === undefined) continue;
      if (f.x < nearBox.x - 400 || f.x > nearBox.x + nearBox.w + 400 || f.y < nearBox.y - 400 || f.y > nearBox.y + nearBox.h + 400) continue;
      const b = worldBox(type, en, f, null);
      if (near(b)) addBox(b);
    }
  } else if (type === "back" || type === "front") {
    const back = MAP.sections.back; if (!back) return targets;
    const front = type === "front" ? 1 : 0;
    for (const en of back.children) {
      if (excludeEntries.has(en)) continue;
      const f = fields(en); if (f.bS === undefined) continue;
      if ((String(f.front) === "1" ? 1 : 0) !== front) continue;
      const b = worldBox(type, en, f, null);
      if (near(b)) addBox(b);
    }
  }
  return targets;
}
// 求吸附位移: 优先对齐附近元素/立足点 (阈值内最近者), 某轴无对齐目标时用 4px 网格兜底
function snapBoxDelta(box, targets, thr, gridAnchor) {
  let dx = null, dy = null;
  const curXs = [box.x, box.x + box.w / 2, box.x + box.w];
  const curYs = [box.y, box.y + box.h / 2, box.y + box.h];
  for (const t of targets) {
    for (const c of curXs) for (const tx of t.xs) { const d = tx - c; if (Math.abs(d) <= thr && (dx === null || Math.abs(d) < Math.abs(dx))) dx = d; }
    for (const c of curYs) for (const ty of t.ys) { const d = ty - c; if (Math.abs(d) <= thr && (dy === null || Math.abs(d) < Math.abs(dy))) dy = d; }
  }
  if (dx === null && gridAnchor) dx = Math.round(gridAnchor[0] / SNAP_GRID) * SNAP_GRID - gridAnchor[0];
  if (dy === null && gridAnchor) dy = Math.round(gridAnchor[1] / SNAP_GRID) * SNAP_GRID - gridAnchor[1];
  return [dx || 0, dy || 0];
}
function snapThresholdWorld() { return SNAP_PX / Math.max(0.01, view.z); }
// 放置前的吸附: 返回 [wx', wy']
function snapPlacementPoint(type, wx, wy, box, gridAnchor, layer) {
  if (!snapOn) return [wx, wy];
  const targets = collectSnapTargets(type, new Set(), box);
  const [dx, dy] = snapBoxDelta(box, targets, snapThresholdWorld(), gridAnchor);
  return [wx + dx, wy + dy];
}
// 图层 info 必须带 tS (地块材质集名), 否则客户端/编辑器 drawTiles 找不到材质集, 放下的地块不显示。
// 自制图多为纯 obj 造景, 各层 info 为空; 放地块时补上 tS (目标层材质切到所选地块所属集合)。
function ensureLayerTileSet(lay, set) {
  if (!lay.info) lay.info = { kind: "sub", name: "info", children: [] };
  if (!Array.isArray(lay.info.children)) lay.info.children = [];
  const el = lay.info.children.find(c => c.name === "tS");
  if (el) el.value = set;
  else lay.info.children.push({ kind: "string", name: "tS", value: set });
}
// 框选铺地板: 先按官方地图的拼块规律生成整片矩形平台 (90x60 网格):
//   主体每格 bsc; 顶行 enH0 (画在顶边外沿); 底边外一行 enH1; 左列 enV0 / 右边界外一列 enV1; 四角 edU/edD。
// 同一类别按该素材集可用变体 no 随机混搭 (避开左/上邻居已用的 no), 不是同格复制粘贴。全部条目一次入历史可 Ctrl+Z 整片撤销。
function fillTileBox(ref, rect) {
  const lay = targetLayer(tileTarget, "tile");
  if (!lay) return;
  const parts = String(ref || "").split("/");
  if (parts.length < 3) { toast("请先在素材区点选一个地板块作为风格"); return; }
  const set = parts[0];
  ensureLayerTileSet(lay, set);
  ensureSpriteSetLoaded("Tile_" + set);
  const m = SPRITES["Tile_" + set];
  if (!m) { toast("找不到地块素材集 " + set); return; }
  const byCat = {};
  for (const [k, rec] of Object.entries(m)) {
    const p = k.split("/");
    if (p.length < 3 || p[0] !== set) continue;
    (byCat[p[1]] = byCat[p[1]] || []).push({ no: +p[2], rec });
  }
  if (!byCat.bsc && !byCat.enH0) { toast("该风格缺少 bsc/enH0 地板块, 无法自动铺地板"); return; }
  const imOf = rec => IMG["Tile_" + set + "/" + rec.png.replace(".png", "")];
  let cellW = 90, cellH = 60;
  const base = (byCat.bsc && byCat.bsc[0]) || (byCat.enH0 && byCat.enH0[0]);
  if (base) { const im = imOf(base.rec); if (drawable(im)) { cellW = im.naturalWidth || 90; cellH = im.naturalHeight || 60; } }
  const x0 = Math.min(rect.x0, rect.x1), x1 = Math.max(rect.x0, rect.x1);
  const y0 = Math.min(rect.y0, rect.y1), y1 = Math.max(rect.y0, rect.y1);
  const cols = Math.max(1, Math.round((x1 - x0) / cellW));
  const rows = Math.max(1, Math.round((y1 - y0) / cellH));
  const gx = Math.round(x0 / cellW) * cellW;   // 对齐全局 90x60 网格 (与官方地图一致)
  const gy = Math.round(y0 / cellH) * cellH;
  const used = {};
  const pickNo = (cat, c, r) => {
    const list = byCat[cat]; if (!list || !list.length) return null;
    if (list.length === 1) return list[0].no;
    const avoid = new Set();
    for (const key of [cat + "|" + (c - 1) + "|" + r, cat + "|" + c + "|" + (r - 1)]) {
      const v = used[key]; if (v !== undefined) avoid.add(v);
    }
    let pool = list.filter(x => !avoid.has(x.no));
    if (!pool.length) pool = list;
    return pool[Math.floor(Math.random() * pool.length)].no;
  };
  const t = ensureContainer(lay, "tile");
  const entries = [];
  const addTile = (u, no, tx, ty, key) => {
    used[key] = no;
    const entry = { kind: "sub", name: nextEntryName(t.children), children: [
      { kind: "int", name: "x", value: Math.round(tx) }, { kind: "int", name: "y", value: Math.round(ty) },
      { kind: "string", name: "u", value: u }, { kind: "int", name: "no", value: no },
      { kind: "int", name: "zM", value: 1 }] };
    t.children.push(entry);
    entries.push(entry);
  };
  const put = (cat, tx, ty, key) => {
    const no = pickNo(cat, key.c, key.r);
    if (no !== null) addTile(cat, no, tx, ty, key.catKey);
  };
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cx = gx + c * cellW, cy = gy + r * cellH;
      const baseKey = (cat) => ({ c, r, catKey: cat + "|" + c + "|" + r });
      if (byCat.bsc) put("bsc", cx, cy, baseKey("bsc"));
      if (r === 0 && byCat.enH0) put("enH0", cx, cy, baseKey("enH0"));
      if (c === 0 && byCat.enV0) put("enV0", cx, cy, baseKey("enV0"));
      if (c === cols - 1 && byCat.enV1) put("enV1", cx + cellW, cy, baseKey("enV1"));
      if (r === 0 && (c === 0 || c === cols - 1) && byCat.edU) put("edU", c === 0 ? cx : cx + cellW, cy, baseKey("edU"));
    }
  }
  // 底边: 所有主体列下方一行 enH1, 左右下角 edD
  for (let c = 0; c < cols; c++) {
    if (!byCat.enH1) break;
    const cx = gx + c * cellW, by = gy + rows * cellH;
    put("enH1", cx, by, { c, r: rows, catKey: "enH1|" + c + "|" + rows });
  }
  if (byCat.edD) {
    const by = gy + rows * cellH;
    put("edD", gx, by, { c: 0, r: rows, catKey: "edD|0|" + rows });
    put("edD", gx + cols * cellW, by, { c: cols, r: rows, catKey: "edD|" + cols + "|" + rows });
  }
  if (!entries.length) { toast("没有生成地板块"); return; }
  pushHistory({ type: "add", items: entries.map(e => ({ list: t.children, entry: e })) });
  refreshLayerCounts(); renderLayerPanel();
  setStatus("框选铺地板: " + cols + "×" + rows + " → 共 " + entries.length + " 块 (bsc 填充 + 上/下沿 + 左右边 + 四角) · Ctrl+Z 整片撤销");
  toast("框选铺地板: " + cols + "×" + rows + " · " + entries.length + " 块");
}
function placeAsset(wx, wy, shift, inPreview) {
  const pm = placeMode;
  try {
    if (pm.type === "tile") {
      const lay = targetLayer(tileTarget, "tile"); if (!lay) return;
      const t = ensureContainer(lay, "tile");
      const parts = pm.ref.split("/");
      const u = parts[parts.length - 2], no = +parts[parts.length - 1];
      ensureLayerTileSet(lay, parts[0]);
      ensureSpriteSetLoaded("Tile_" + parts[0]);
      let px = wx, py = wy;
      if (snapOn) {   // 磁性吸附: 对齐附近地板块/立足点, 无对齐时 4px 网格兜底
        const inft = lay.info && lay.info.children ? lay.info.children.find(c => c.name === "tS") : null;
        const ts = inft ? inft.value : null;
        const kind = "Tile_" + ts;
        const rec = ts ? spriteFor(kind, ts + "/" + u + "/" + no) : null;
        const im = rec ? IMG[kind + "/" + rec.png.replace(".png", "")] : null;
        if (rec && drawable(im)) {
          const ox = rec.origin ? rec.origin[0] : 0, oy = rec.origin ? rec.origin[1] : 0;
          const box = { x: wx - ox, y: wy - oy, w: im.naturalWidth, h: im.naturalHeight };
          [px, py] = snapPlacementPoint("tile", wx, wy, box, [wx, wy], lay);
        }
      }
      const entry = { kind: "sub", name: nextEntryName(t.children), children: [
        { kind: "int", name: "x", value: Math.round(px) }, { kind: "int", name: "y", value: Math.round(py) },
        { kind: "string", name: "u", value: u }, { kind: "int", name: "no", value: no },
        { kind: "int", name: "zM", value: 1 }] };
      t.children.push(entry);
      pushHistory({ type: "add", list: t.children, entry });
      select({ type: "tile", list: t.children, idx: t.children.length - 1, entry, layer: lay });
    } else if (pm.type === "obj") {
      const lay = targetLayer(objTarget, "obj"); if (!lay) return;
      const o = ensureContainer(lay, "obj");
      let px = wx, py = wy;
      if (snapOn) {
        const kind = "Obj_" + pm.oS;
        const rec = spriteFor(kind, pm.oS + "/" + pm.l0 + "/" + pm.l1 + "/" + pm.l2);
        const im = rec ? IMG[kind + "/" + rec.png.replace(".png", "")] : null;
        if (rec && drawable(im)) {
          const ox = rec.origin ? rec.origin[0] : 0, oy = rec.origin ? rec.origin[1] : 0;
          const box = { x: wx - ox, y: wy - oy, w: im.naturalWidth, h: im.naturalHeight };
          [px, py] = snapPlacementPoint("obj", wx, wy, box, [wx, wy], lay);
        }
      }
      const entry = { kind: "sub", name: nextEntryName(o.children), children: [
        { kind: "string", name: "oS", value: pm.oS }, { kind: "string", name: "l0", value: pm.l0 },
        { kind: "string", name: "l1", value: pm.l1 }, { kind: "string", name: "l2", value: pm.l2 },
        { kind: "int", name: "x", value: Math.round(px) }, { kind: "int", name: "y", value: Math.round(py) },
        { kind: "int", name: "z", value: 1 }, { kind: "int", name: "f", value: 0 }] };
      o.children.push(entry);
      pushHistory({ type: "add", list: o.children, entry });
      select({ type: "obj", list: o.children, idx: o.children.length - 1, entry, layer: lay });
    } else if (pm.type === "back") {
      const bk = MAP.sections.back; if (!bk) { toast("地图无 back 节点"); return; }
      // back 的 x/y 是客户端屏幕锚点 (0 = 视口中心): 编辑主视图按世界坐标锚定显示,
      // 放置时主视图直接取点击世界坐标 - 半屏; 游戏视野框内按框内游戏相机换算, 保证落在点击处
      const halfW = previewRes.w / 2, halfH = previewRes.h / 2;
      let bx, by;
      if (inPreview) {
        const cam = previewCameraState();
        bx = (wx - cam.camX) - halfW;
        by = (wy - cam.camY) - halfH;
      } else {
        bx = wx - halfW;
        by = wy - halfH;
      }
      let fTmp = { no: +pm.no, x: bx, y: by, rx: 0, ry: 0, front: activeLayer === "front" ? 1 : 0, bS: pm.bS, ani: +pm.ani || 0 };
      if (snapOn) {   // 磁性吸附: 对齐其他背景/网格
        const box = worldBox(activeLayer === "front" ? "front" : "back", null, fTmp, null);
        const targets = collectSnapTargets(activeLayer === "front" ? "front" : "back", new Set(), box);
        const [dx, dy] = snapBoxDelta(box, targets, snapThresholdWorld(), [bx, by]);
        bx += dx; by += dy;
      }
      const entry = { kind: "sub", name: nextEntryName(bk.children), children: [
        { kind: "int", name: "no", value: +pm.no }, { kind: "int", name: "x", value: Math.round(bx) },
        { kind: "int", name: "y", value: Math.round(by) }, { kind: "int", name: "rx", value: 0 },
        { kind: "int", name: "ry", value: 0 }, { kind: "int", name: "type", value: 0 },
        { kind: "int", name: "f", value: 0 }, { kind: "int", name: "a", value: 255 },
        { kind: "int", name: "front", value: activeLayer === "front" ? 1 : 0 },
        { kind: "int", name: "ani", value: +pm.ani || 0 }, { kind: "string", name: "bS", value: pm.bS }] };
      bk.children.push(entry);
      pushHistory({ type: "add", list: bk.children, entry });
      select({ type: activeLayer === "front" ? "front" : "back", list: bk.children, idx: bk.children.length - 1, entry });
    } else if (pm.type === "life") {
      const life = MAP.sections.life; if (!life) return;
      const snap = findFoothold(wx, wy);
      const fy = snap ? snap.y : Math.round(wy);
      const entry = { kind: "sub", name: nextEntryName(life.children), children: [
        { kind: "string", name: "type", value: pm.lifeType }, { kind: "string", name: "id", value: pm.id },
        { kind: "int", name: "x", value: Math.round(wx) }, { kind: "int", name: "y", value: fy },
        { kind: "int", name: "mobTime", value: 0 }, { kind: "int", name: "f", value: 0 },
        { kind: "int", name: "hide", value: 0 }, { kind: "int", name: "fh", value: snap ? snap.fh : -1 },
        { kind: "int", name: "cy", value: fy }, { kind: "int", name: "rx0", value: Math.round(wx) - 100 },
        { kind: "int", name: "rx1", value: Math.round(wx) + 100 }] };
      life.children.push(entry);
      pushHistory({ type: "add", list: life.children, entry });
      select({ type: "life", list: life.children, idx: life.children.length - 1, entry });
    } else if (pm.type === "portal") {
      const p = MAP.sections.portal; if (!p) { toast("地图无 portal 节点"); return; }
      const pName = nextEntryName(p.children);
      let pn = "sp" + (+pName + 1);
      const used = new Set(p.children.map(e => (fields(e).pn || "").trim()));
      let k = 1;
      while (used.has(pn)) pn = "sp" + (+pName + 1) + "_" + (k++);
      let px = wx, py = wy;
      if (snapOn) {
        const box = worldBox("portal", null, { x: wx, y: wy, pt: 1 }, null);
        [px, py] = snapPlacementPoint("portal", wx, wy, box, [wx, wy], null);
      }
      const entry = { kind: "sub", name: pName, children: [
        { kind: "string", name: "pn", value: pn }, { kind: "int", name: "pt", value: 1 },
        { kind: "int", name: "x", value: Math.round(px) }, { kind: "int", name: "y", value: Math.round(py) },
        { kind: "int", name: "tm", value: 999999999 }, { kind: "string", name: "tn", value: "" },
        { kind: "string", name: "script", value: "" }] };
      p.children.push(entry);
      pushHistory({ type: "add", list: p.children, entry });
      select({ type: "portal", list: p.children, idx: p.children.length - 1, entry });
    }
    markDirty();
    refreshLayerCounts(); renderLayerPanel();
    toast("已放置: " + pm.label + (pm.type === "obj" ? " → 层 " + objTarget : ""));
  } finally {
    if (!shift) { cancelPlace(); setStatus("放置完成"); }
    else setBanner("🎯 放置: " + pm.label + " (连放中) — ESC/右键=结束");
    draw();
  }
}
function findFoothold(x, y) {
  let best = null, bestName = 0;
  walkFhNodes((node, list, f) => {
    if (f.y1 !== f.y2) return;
    if (x >= Math.min(f.x1, f.x2) - 5 && x <= Math.max(f.x1, f.x2) + 5 && f.y1 >= y - 60) {
      if (!best || Math.abs(f.y1 - y) < Math.abs(best.y1 - y)) { best = f; bestName = +node.name || 0; }
    }
  });
  return best ? { fh: bestName, y: best.y1 } : null;
}

// ---------- 工具栏 ----------
function renderTools() {
  const row = $s("toolRow"); row.innerHTML = "";
  const mk = (label, mode, on) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.className = (toolMode === mode && on !== false) ? "green on" : "gray off";
    b.onclick = () => setTool(mode);
    row.appendChild(b);
    return b;
  };
  mk("选择", "select");
  if (activeLayer === "tile") {
    const tb = document.createElement("button");
    tb.id = "btnTileBox";
    tb.textContent = "🧱 框选铺地板:" + (tileBoxOn ? "开" : "关");
    tb.className = tileBoxOn ? "green on" : "gray off";
    tb.title = "开启后: 在素材区点选一个地板块风格 → 画布拖框 → 自动按 上沿/侧边/下沿/填充 生成整片地板 (变体随机混搭, 非简单复制)";
    tb.onclick = () => {
      tileBoxOn = !tileBoxOn;
      localStorage.setItem("bd_tilebox", tileBoxOn ? "1" : "0");
      if (tileBoxOn && placeMode && placeMode.type !== "tile") cancelPlace();
      renderTools();
      if (tileBoxOn && placeMode && placeMode.type === "tile")
        setBanner("🧱 框选铺地板: 在画布拖拽框选区域 (风格 " + placeMode.label + ") · ESC/右键=取消");
      else if (tileBoxOn)
        setBanner("🧱 框选铺地板: 先在素材区点选一个地板块风格 → 再在画布拖框");
      else if (placeMode)
        setBanner("🎯 放置: " + placeMode.label + " — 单击画布放置 · Shift=连放 · ESC/右键=取消");
      else setBanner(null);
      toast(tileBoxOn ? "框选铺地板: 开 (选风格 → 拖框生成整片地板)" : "框选铺地板: 关 (恢复单击放置)");
      draw();
    };
    row.appendChild(tb);
  }
  if (activeLayer === "guide") {
    mk("画立足点", "fh");
    mk("画梯子", "ladder");
    mk("画绳索", "rope");
  }
  if (activeLayer === "portal") mk("放置传送门", "portal");
  // 磁性吸附开关 (默认开; 只影响鼠标拖动/点击放置, 属性面板输入坐标不吸附)
  const sb = document.createElement("button");
  sb.id = "btnSnap";
  sb.textContent = "🧲 吸附:" + (snapOn ? "开" : "关");
  sb.className = snapOn ? "green on" : "gray off";
  sb.title = "磁性吸附: 鼠标拖动/放置时自动对齐附近元素与立足点 (阈值 " + SNAP_PX + "px), 无对齐目标时吸附到 " + SNAP_GRID + "px 网格; 属性面板直接输入坐标不吸附";
  sb.onclick = () => {
    snapOn = !snapOn;
    localStorage.setItem("bd_snap", snapOn ? "1" : "0");
    renderTools();
    toast(snapOn ? "磁性吸附: 开 (拖动/放置时自动对齐)" : "磁性吸附: 关 (可自由摆放像素)");
  };
  row.appendChild(sb);
  const hint = { back: "点画布选背景 (屏幕锚点, 拖动改 x/y) · 素材区可添加新背景",
                 front: "前景 = 覆盖在角色上面的背景条目 (front=1)",
                 tile: tileBoxOn ? "框选铺地板: 素材区点选风格 → 画布拖框自动生成整片地板 (含上/下沿与左右边)" : "素材区选地板块 → 画布点击落位 · 可选放置层 · 可开「框选铺地板」",
                 obj: "素材区选装饰 → 画布点击落位 · 可选放置层",
                 life: "素材区选怪物/NPC → 画布点击落位 (自动吸附立足点)",
                 guide: "画立足点: 点两端 · 画梯子/绳索: 点上端再点下端",
                 portal: "放置传送门: 点画布落位 (默认 pt=1 普通门), 属性里改 pn/pt/tm/tn" }[activeLayer];
  const h = document.createElement("div");
  h.className = "hint"; h.style.marginTop = "4px"; h.textContent = hint || "";
  row.appendChild(h);
}
function setTool(mode) {
  toolMode = mode;
  cancelPlace();
  if (mode !== "select") setBanner({
    fh: "📏 画立足点: 单击第一个端点 → 再单击第二个端点 (ESC=结束)",
    ladder: "🪜 画梯子: 单击上端 → 再单击下端 (ESC=结束)",
    rope: "🪢 画绳索: 单击上端 → 再单击下端 (ESC=结束)",
    portal: "🚪 放置传送门: 单击画布落位 · Shift=连放 · ESC/右键=取消"
  }[mode] || "");
  renderTools();
  draw();
}

// ---------- 素材区 (随激活层切换) ----------
let thumbObs = null;
function freshThumbObserver() {
  if (thumbObs) thumbObs.disconnect();
  thumbObs = new IntersectionObserver(es => {
    for (const en of es) if (en.isIntersecting) { en.target.src = en.target.dataset.src; thumbObs.unobserve(en.target); }
  }, { root: $s("assetGrid"), rootMargin: "100px" });
}
async function fetchJSON(url) { const r = await fetch(url); if (!r.ok) throw new Error("http " + r.status); return r.json(); }
// POST 统一处理: 后端出错时返回 text/plain, 也转成 {ok:false,error}
async function postJSON(url, body) {
  const resp = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const txt = await resp.text();
  try { return JSON.parse(txt); }
  catch (e) { return { ok: false, error: "HTTP " + resp.status + " " + (txt || "").slice(0, 300) }; }
}
function gridThumb(src, title, onclick, lazy) {
  const im = document.createElement("img");
  im.title = title || "";
  if (lazy) { im.dataset.src = src; thumbObs.observe(im); }
  else im.src = src;
  if (onclick) im.onclick = onclick;
  return im;
}
function gridItem(children, name, onclick) {
  const div = document.createElement("div");
  div.className = "it";
  for (const c of children) div.appendChild(c);
  if (name) { const nm = document.createElement("div"); nm.className = "nm"; nm.textContent = name; div.appendChild(nm); }
  if (onclick) div.onclick = onclick;
  return div;
}
function renderAssetArea() {
  const grid = $s("assetGrid");
  const head = $s("assetHead");
  const hint = $s("assetHint");
  head.innerHTML = ""; grid.innerHTML = ""; hint.textContent = "";
  if (thumbObs) thumbObs.disconnect();
  const kwEl = $s("assetSearch");
  const needSearch = ["obj", "back", "front", "life"].includes(activeLayer);
  kwEl.style.display = needSearch ? "" : "none";
  if (activeLayer !== lastAssetLayer) { kwEl.value = ""; lastAssetLayer = activeLayer; }  // 换层才清空, 保住搜索词
  const kwGet = () => kwEl.value.trim().toLowerCase();
  kwEl.oninput = () => renderAssetArea();
  $s("assetTitle").textContent = { back: "素材 · 背景", front: "素材 · 前景", tile: "素材 · 地板",
    obj: "素材 · 贴图", life: "素材 · 生命", guide: "素材 · 绳梯/立足点", portal: "素材 · 传送门" }[activeLayer];

  if (activeLayer === "tile") {
    const sets = Object.keys(SPRITES).filter(s => s.startsWith("Tile_")).map(s => s.slice(5));
    const lay0 = MAP.layers.find(l => l.name === "0");
    const t = lay0 && lay0.info && lay0.info.children ? lay0.info.children.find(c => c.name === "tS") : null;
    let cur = t ? t.value : (sets[0] || "");
    const row = document.createElement("div"); row.className = "row";
    const sel1 = document.createElement("select"); sel1.style.flex = "1";
    for (const s of sets) { const o = document.createElement("option"); o.value = s; o.textContent = s; sel1.appendChild(o); }
    if (sets.includes(cur)) sel1.value = cur;
    const btn = document.createElement("button"); btn.textContent = "材质应用到全层";
    btn.onclick = async () => {
      const set = sel1.value;
      for (const lay of MAP.layers) ensureLayerTileSet(lay, set);
      ensureSpriteSetLoaded("Tile_" + set);
      // 材质切换只改内存中的 tS → 存草稿 → 导入双端时统一写盘 (不再直接保存双端)
      markDirty(); draw();
      toast("地板材质 → " + set + " (已应用到草稿, 导入双端生效)");
    };
    row.appendChild(sel1); row.appendChild(btn);
    const row2 = document.createElement("div"); row2.className = "row";
    row2.innerHTML = '<label>放置到层</label>';
    const selL = document.createElement("select");
    for (let i = 0; i < 8; i++) { const o = document.createElement("option"); o.value = String(i); o.textContent = "层 " + i; selL.appendChild(o); }
    selL.value = tileTarget; selL.onchange = () => { tileTarget = selL.value; };
    row2.appendChild(selL);
    head.appendChild(row); head.appendChild(row2);
    buildTilePalette(grid, sel1.value, kwGet);
    sel1.onchange = () => buildTilePalette(grid, sel1.value, kwGet);
    hint.textContent = tileBoxOn
      ? "框选铺地板已开: 点一块地板块选风格 → 画布拖框自动生成整片地板 (同一风格可连续框多处; 再点别的块换风格)"
      : "点击 piece → 画布单击放置 (Shift=连放) · 放置目标层可切换 · 工具栏可开「🧱 框选铺地板」";
    return;
  }
  if (activeLayer === "obj" || activeLayer === "back" || activeLayer === "front") {
    const cat = activeLayer === "obj" ? "obj" : "back";
    const row = document.createElement("div"); row.className = "row";
    if (activeLayer === "obj") {
      row.innerHTML = "<label>放置到层</label>";
      const selL = document.createElement("select");
      selL.id = "objLayerSel";
      fillLayerSelect(selL);
      row.appendChild(selL);
      head.appendChild(row);
    }
    freshThumbObserver();
    buildDirList(grid, cat, kwGet);
    hint.textContent = (activeLayer === "obj" ? "装饰" : "背景") + "目录 → 点缩略图进入 pieces → 点击放置";
    return;
  }
  if (activeLayer === "life") {
    freshThumbObserver();
    const row = document.createElement("div"); row.className = "row";
    const bm = document.createElement("button"); bm.textContent = "怪物"; bm.className = lifeCat === "mob" ? "green on" : "gray off";
    const bn = document.createElement("button"); bn.textContent = "NPC"; bn.className = lifeCat === "npc" ? "green on" : "gray off";
    bm.onclick = () => { lifeCat = "mob"; renderAssetArea(); };
    bn.onclick = () => { lifeCat = "npc"; renderAssetArea(); };
    row.appendChild(bm); row.appendChild(bn);
    head.appendChild(row);
    buildLifeList(grid, kwGet);
    hint.textContent = "点缩略图查看模型帧 (优先 stand) → 点击帧后画布放置 (自动吸附立足点)";
    return;
  }
  if (activeLayer === "portal") {
    const b = document.createElement("button"); b.className = "green"; b.textContent = "🚪 放置传送门 (画布点击落位)";
    b.onclick = () => setPlaceMode({ type: "portal", label: "传送门 (pt=1)" });
    head.appendChild(b);
    hint.textContent = "pt: 0=隐藏脚本门 1=普通门 2=床 3=内部门 … · pn=名称(自动生成) · tm/tn=目标图/目标门";
    return;
  }
  if (activeLayer === "guide") {
    hint.textContent = "用上方工具栏: 画立足点(点两端) / 画梯子 / 画绳索(点上下端)。立足点=角色站立判定(红), 梯子/绳索=攀爬判定(橙/黄)";
  }
}
function buildTilePalette(grid, set, kwGet) {
  grid.innerHTML = "";
  const m = SPRITES["Tile_" + set]; if (!m) return;
  const kw = (typeof kwGet === "function" ? kwGet() : (kwGet || "")).toLowerCase();
  freshThumbObserver();
  for (const [rel, rec] of Object.entries(m)) {
    if (!rel.includes("/")) continue;
    if (kw && !rel.toLowerCase().includes(kw)) continue;
    const im = gridThumb("sprites/Tile_" + set + "/" + rec.png, rel, () => {
      setPlaceMode({ type: "tile", ref: rel, label: "tile " + rel });
    });
    grid.appendChild(im);
  }
}
async function buildDirList(grid, cat, kwGet) {
  grid.innerHTML = "";
  setStatus("加载 " + cat + " 目录...");
  if (!libCache[cat]) {
    try { libCache[cat] = await fetchJSON("/api/objects?dir=" + (cat === "obj" ? "Obj" : "Back")); }
    catch (e) { setStatus("目录加载失败: " + e); return; }
  }
  const items = libCache[cat].items.filter(n => !kwGet() || n.toLowerCase().includes(kwGet()));
  for (const n of items) {
    const rel = (cat === "obj" ? "Obj/" : "Back/") + n + ".img";
    const im = gridThumb("/api/preview?rel=" + rel, n);
    const nm = document.createElement("div"); nm.className = "nm"; nm.textContent = n;
    const div = document.createElement("div"); div.className = "it";
    div.appendChild(im); div.appendChild(nm);
    div.onclick = () => openDirPieces(cat, n, rel);
    grid.appendChild(div);
  }
  setStatus(items.length + " 个 " + cat + " 目录 (懒加载缩略图)");
}
async function openDirPieces(cat, name, rel) {
  const grid = $s("assetGrid"); grid.innerHTML = "";
  setStatus("导出/加载 " + rel + " ...");
  let r;
  try { r = await fetchJSON("/api/export?rel=" + rel + "&t=" + Date.now()); }
  catch (e) { setStatus("导出失败: " + e); return; }
  registerExportedSprites(r.dir, r.manifest);
  freshThumbObserver();
  const back = gridItem([], "← 返回" + name, () => renderAssetArea());
  grid.appendChild(back);
  for (const [k, rec] of Object.entries(r.manifest)) {
    const im = gridThumb("sprites/" + r.dir + "/" + rec.png, k);
    const nm = document.createElement("div"); nm.className = "nm"; nm.textContent = k.split("/").slice(1).join("/") + (rec.delay ? " (" + rec.delay + "ms)" : "");
    const div = document.createElement("div"); div.className = "it";
    div.appendChild(im); div.appendChild(nm);
    div.onclick = () => onPieceClick(r.dir, k);
    grid.appendChild(div);
  }
  setStatus(Object.keys(r.manifest).length + " 个 piece — 点击放置");
}
function onPieceClick(dirName, key) {
  if (dirName.startsWith("Tile_")) { setPlaceMode({ type: "tile", ref: key, label: "tile " + key }); return; }
  if (dirName.startsWith("Obj_")) {
    // 关键: manifest 键是 <oS>/<l0>/<l1>/<l2>/<帧...> (含最后的 frame 段),
    // 而地图 obj 条目的 l2 在官方数据里永远是单段 <parts[3]> (帧是节点内部子项)。
    // 旧代码 l2=parts.slice(3).join("/") 会把帧号也拼进 l2 (如 connect/ladder/0/0/0 → l2="0/0"),
    // 客户端取 <oS>/<l0>/<l1>/<l2> 拿到帧节点而非 obj 节点 → 进图崩 0x80004003。
    const parts = key.split("/");
    const l2 = parts.length >= 4 ? parts[3] : "0";
    setPlaceMode({ type: "obj", oS: parts[0], l0: parts[1], l1: parts[2], l2, label: "obj " + key });
    return;
  }
  if (dirName.startsWith("Back_")) {
    const parts = key.split("/");
    // 键形如 <set>/back/<no> (静态) 或 <set>/ani/<组>/<帧> (动画): 动画组必须置 ani=1
    const isAni = parts[1] === "ani";
    setPlaceMode({ type: "back", bS: parts[0], no: parts[2], ani: isAni ? 1 : 0, label: "背景 " + key });
    return;
  }
}
async function buildLifeList(grid, kwGet) {
  grid.innerHTML = "";
  setStatus("加载名字表...");
  if (!libCache[lifeCat]) {
    try { libCache[lifeCat] = await fetchJSON("/api/names?type=" + lifeCat); }
    catch (e) { setStatus("名字表加载失败: " + e); return; }
  }
  const items = libCache[lifeCat].filter(n => !kwGet() || (n.id + " " + n.name).toLowerCase().includes(kwGet()));
  for (const n of items.slice(0, 400)) {
    const rel = (lifeCat === "mob" ? "Mob/" : "Npc/") + n.id + ".img";
    const im = gridThumb("/api/preview?rel=" + rel, n.name);
    const nm = document.createElement("div"); nm.className = "nm"; nm.textContent = n.id + " " + n.name;
    const div = document.createElement("div"); div.className = "it";
    div.appendChild(im); div.appendChild(nm);
    div.onclick = () => openLifeFrames(n);
    grid.appendChild(div);
  }
  setStatus(items.length + " 个 (显示前 400)");
}
async function openLifeFrames(n) {
  const grid = $s("assetGrid"); grid.innerHTML = "";
  const rel = (lifeCat === "mob" ? "Mob/" : "Npc/") + n.id + ".img";
  setStatus("导出/加载 " + n.id + " 模型...");
  let r;
  try { r = await fetchJSON("/api/export?rel=" + rel + "&t=" + Date.now()); }
  catch (e) { setStatus("导出失败: " + e); return; }
  registerExportedSprites(r.dir, r.manifest);
  freshThumbObserver();
  grid.appendChild(gridItem([], "← 返回", () => renderAssetArea()));
  const keys = Object.keys(r.manifest);
  const standKeys = keys.filter(k => { const seg = k.split("/")[1] || ""; return seg.startsWith("stand"); });
  const showKeys = standKeys.length ? standKeys : keys.slice(0, 24);
  for (const k of showKeys) {
    const rec = r.manifest[k];
    const im = gridThumb("sprites/" + r.dir + "/" + rec.png, k);
    const nm = document.createElement("div"); nm.className = "nm"; nm.textContent = k.split("/").slice(1).join("/");
    const div = document.createElement("div"); div.className = "it";
    div.appendChild(im); div.appendChild(nm);
    div.onclick = () => setPlaceMode({
      type: "life", lifeType: lifeCat === "mob" ? "m" : "n", id: n.id,
      label: (lifeCat === "mob" ? "怪物 " : "NPC ") + n.id + " " + n.name
    });
    grid.appendChild(div);
  }
  setStatus(showKeys.length + " 帧 — 点击帧后画布放置");
}

// ---------- 地图 BGM (info.bgm) ----------
function currentBgm() {
  const info = MAP && MAP.sections && MAP.sections.info;
  const c = info && (info.children || []).find(x => x.name === "bgm");
  return c ? String(c.value || "") : "";
}
function buildBgmView() {
  const cur = currentBgm();
  const kw = (($s("bgmSearch").value || "").trim().toLowerCase());
  const orig = BGMS.filter(n => !n.startsWith("BgmCustom/") && (!kw || n.toLowerCase().includes(kw)));
  const custom = BGMS.filter(n => n.startsWith("BgmCustom/") && (!kw || n.toLowerCase().includes(kw)));
  const pending = [...pendingBgmFiles.entries()].filter(([, it]) =>
    !it.importedBgm && (!kw || (it.folder + "/" + it.name + " " + it.path).toLowerCase().includes(kw)));
  bgmViewCounts = { orig: orig.length, custom: custom.length, pending: pending.length };
  bgmViewItems = [];
  for (const n of orig) bgmViewItems.push({ value: n, text: n, kind: "orig" });
  for (const n of custom) bgmViewItems.push({ value: n, text: "★ " + n.slice(10), kind: "custom" });
  for (const [k, it] of pending) bgmViewItems.push({ value: k, text: "★ (待导入) " + it.folder + "/" + it.name, kind: "pending" });
  if (cur && !BGMS.includes(cur) && !pendingBgmFiles.has(cur)) {
    bgmViewItems.push({ value: cur, text: cur + " (当前 · 曲库未收录)", kind: "orig" });
  }
  return { orig, custom, pending, kw };
}
function updateBgmPickBtn() {
  const b = $s("bgmPickBtn"); if (!b) return;
  const it = bgmViewItems.find(x => x.value === selectedBgm);
  b.textContent = it ? it.text : (selectedBgm || "选择曲目");
  b.title = b.textContent;
}
function renderBgmListSlice() {
  const list = $s("bgmList"); if (!list) return;
  const st = list.scrollTop;
  const frag = document.createDocumentFragment();
  let curSec = "";
  for (const it of bgmViewItems.slice(0, bgmViewLimit)) {
    if (it.kind === "orig" && curSec !== "orig") {
      curSec = "orig";
      const gh = document.createElement("div");
      gh.className = "bgm-gh"; gh.textContent = "原有 BGM (" + bgmViewCounts.orig + ")";
      frag.appendChild(gh);
    } else if (it.kind !== "orig" && curSec !== "folder") {
      curSec = "folder";
      const sep = document.createElement("div");
      sep.className = "bgm-sep"; sep.textContent = "──────── 导入文件夹 BGM ────────";
      frag.appendChild(sep);
      const gh = document.createElement("div");
      gh.className = "bgm-gh";
      gh.textContent = "导入文件夹 BGM (" + (bgmViewCounts.custom + bgmViewCounts.pending) + ")";
      frag.appendChild(gh);
    }
    const d = document.createElement("div");
    d.className = "bgm-it" + (it.value === selectedBgm ? " on" : "");
    d.textContent = it.text; d.title = it.text; d.dataset.value = it.value;
    frag.appendChild(d);
  }
  list.innerHTML = "";
  list.appendChild(frag);
  list.scrollTop = st;
  const more = $s("bgmMore");
  if (more) {
    more.textContent = bgmViewItems.length > bgmViewLimit
      ? "已显示 " + bgmViewLimit + " / " + bgmViewItems.length + " 首 · 滚动到底加载更多"
      : (bgmViewItems.length ? "共 " + bgmViewItems.length + " 首" : "无匹配曲目");
  }
}
function setSelectedBgm(v) {
  if (selectedBgm !== v && bgmAudio) stopBgmPreview();
  selectedBgm = v || "";
  updateBgmPickBtn();
  const list = $s("bgmList");
  if (list) list.querySelectorAll(".bgm-it").forEach(el =>
    el.classList.toggle("on", el.dataset.value === selectedBgm));
}
function renderBgmSelect(keepSelection) {
  const { orig, custom, pending, kw } = buildBgmView();
  const has = v => bgmViewItems.some(x => x.value === v);
  if (keepSelection && has(selectedBgm)) {
    // 搜索过滤时尽量保留当前选中的曲目
  } else {
    selectedBgm = (kw && has(selectedBgm)) ? selectedBgm :
      (kw ? (orig[0] || custom[0] || (pending[0] && pending[0][0]) || "")
          : (currentBgm() || orig[0] || custom[0] || (pending[0] && pending[0][0]) || ""));
  }
  bgmViewLimit = 150;
  updateBgmPickBtn();
  renderBgmListSlice();
}
function refreshBgmUI() {
  const cur = currentBgm();
  const curEl = $s("bgmCur"), btn = $s("bgmApply");
  if (!curEl || !btn) return;
  curEl.textContent = cur || "(无)";
  curEl.title = cur;
  // 折叠时标题行右侧始终显示当前地图 BGM 名称
  const sum = $s("sectInfo_bgm");
  if (sum) { sum.textContent = cur || "(未设置 BGM)"; sum.title = cur || "未设置 BGM"; }
  renderBgmSelect();
  btn.disabled = !mapEditable;
  btn.title = mapEditable ? "把所选曲目写入地图 info.bgm" : "只读地图不可修改 BGM";
}
async function loadBgmList() {
  try {
    const j = await fetchJSON("/api/bgms?t=" + Date.now());
    BGMS = j.bgms || [];
    refreshBgmUI();
  } catch (e) {
    const h = $s("bgmHint"); if (h) h.textContent = "曲目列表加载失败: " + (e.message || e);
  }
}
function setMapBgm(name) {
  if (!MAP) return;
  name = String(name || "").trim();
  if (!name) { toast("请先选择曲目"); return; }
  if (BGMS.length && !BGMS.includes(name) && name !== currentBgm()) {
    toast("曲库中找不到: " + name); return;
  }
  if (!MAP.sections) MAP.sections = {};
  const info = MAP.sections.info || (MAP.sections.info = { kind: "sub", name: "info", children: [] });
  if (!Array.isArray(info.children)) info.children = [];
  const c = info.children.find(x => x.name === "bgm");
  const old = c ? String(c.value || "") : "";
  if (old === name) { toast("BGM 未变化: " + name); return; }
  pushHistory({ type: "field", items: [{ entry: info, name: "bgm", oldValue: old, existed: !!c, kind: "string" }] });
  if (c) { c.kind = "string"; c.value = name; }
  else info.children.push({ kind: "string", name: "bgm", value: name });
  markDirty(); refreshBgmUI(); draw();
  toast("地图 BGM → " + name + " (Ctrl+S 存草稿, 再点导入双端生效)");
}
function stopBgmPreview() {
  const a = bgmAudio; bgmAudio = null;
  if (a) { a.pause(); try { a.removeAttribute("src"); a.load(); } catch (e) {} }
  if (bgmBlobUrl) { URL.revokeObjectURL(bgmBlobUrl); bgmBlobUrl = null; }
  const b = $s("bgmPlay"); if (b) { b.textContent = "▶ 试听"; b.className = "gray"; }
}
function toggleBgmPreview() {
  if (bgmAudio) { stopBgmPreview(); return; }
  const name = selectedBgm;
  if (!name) { toast("没有可试听的曲目"); return; }
  let src = "/api/bgm/audio?name=" + encodeURIComponent(name), label = name;
  if (name.startsWith("pending:")) {
    const it = pendingBgmFiles.get(name);
    if (!it) { toast("待导入曲目已失效"); return; }
    bgmBlobUrl = URL.createObjectURL(it.file);
    src = bgmBlobUrl;
    label = it.folder + "/" + it.name + " (待导入)";
  }
  const a = new Audio(src);
  a.volume = 0.6;
  bgmAudio = a;
  a.onended = () => { if (bgmAudio === a) stopBgmPreview(); };
  a.onerror = () => { if (bgmAudio === a) { toast("音频解码失败: " + label); stopBgmPreview(); } };
  a.play().then(() => {
    if (bgmAudio !== a) return;
    const b = $s("bgmPlay"); if (b) { b.textContent = "■ 停止"; b.className = "red"; }
    setStatus("试听 BGM: " + label);
  }).catch(e => { toast("试听失败: " + (e.message || e)); if (bgmAudio === a) stopBgmPreview(); });
}
function readFileB64(f) {
  return new Promise((res, rej) => {
    const rd = new FileReader();
    rd.onload = () => res(String(rd.result || "").split(",")[1] || "");
    rd.onerror = () => rej(new Error("读取失败: " + f.name));
    rd.readAsDataURL(f);
  });
}
// 选文件夹仅在下拉框列出候选曲目, 不写入客户端/服务端
function selectBgmDir() {
  const inp = $s("bgmDir"), st = $s("bgmImpStatus");
  const files = Array.from(inp.files || []).filter(f => /\.mp3$/i.test(f.name));
  if (!files.length) { toast("所选文件夹内没有 MP3 文件"); return; }
  const prev = pendingBgmFiles;
  pendingBgmFiles = new Map();
  for (const f of files) {
    const path = f.webkitRelativePath || f.name;
    const parts = path.replace(/\\/g, "/").split("/");
    const key = "pending:" + path;
    const old = prev.get(key);
    pendingBgmFiles.set(key, {
      file: f, path, folder: parts.length > 1 ? parts[0] : "(根目录)", name: f.name,
      importedBgm: old ? old.importedBgm : null
    });
  }
  $s("bgmSearch").value = "";
  renderBgmSelect();
  const firstKey = "pending:" + (files[0].webkitRelativePath || files[0].name);
  if (pendingBgmFiles.has(firstKey)) setSelectedBgm(firstKey);
  st.textContent = "已列出 " + files.length + " 首（尚未导入）· 可试听；点「应用」才导入所选那一首并写入地图";
  toast("已列出 " + files.length + " 首待导入 MP3");
  inp.value = "";
}
// 点「应用」时才按需导入选中的那一首, 再写入地图 info.bgm
async function applyBgmSelection() {
  const name = selectedBgm;
  if (!name) { toast("请先选择曲目"); return; }
  if (!name.startsWith("pending:")) { setMapBgm(name); return; }
  const it = pendingBgmFiles.get(name);
  if (!it) { toast("待导入曲目已失效"); return; }
  if (it.importedBgm) { setMapBgm(it.importedBgm); return; }
  if (!mapEditable) { toast("只读地图不可修改 BGM"); return; }
  if (it.file.size > 15 * 1024 * 1024) { toast("MP3 超过 15MB: " + it.file.name); return; }
  const st = $s("bgmImpStatus"), btn = $s("bgmApply");
  btn.disabled = true; st.textContent = "正在导入 " + it.folder + "/" + it.name + " ...";
  try {
    const b64 = await readFileB64(it.file);
    const r = await postJSON("/api/bgm/import", { files: [{ path: it.path, data: b64 }] });
    if (!r.ok || !r.tracks || !r.tracks.length) throw new Error(r.error || "导入失败");
    const real = r.tracks[0].bgm;
    it.importedBgm = real;
    BGMS = r.bgms || BGMS;
    stopBgmPreview();
    setMapBgm(real);
    setSelectedBgm(real);
    st.textContent = "✅ 已转码导入 " + real + " 并写入当前地图 info.bgm（Ctrl+S 存草稿 → 🚀 导入双端后生效）";
  } catch (e) {
    st.textContent = "导入失败: " + (e.message || e);
    toast("BGM 导入失败: " + (e.message || e));
  } finally {
    btn.disabled = false;
  }
}
$s("bgmSearch").oninput = () => { $s("bgmPicker").classList.add("open"); renderBgmSelect(true); };
$s("bgmPickBtn").onclick = () => {
  const p = $s("bgmPicker");
  p.classList.toggle("open");
  if (p.classList.contains("open")) renderBgmListSlice();
};
$s("bgmPickBtn").onkeydown = e => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $s("bgmPickBtn").click(); }
};
$s("bgmList").onclick = e => {
  const it = e.target.closest(".bgm-it");
  if (!it) return;
  setSelectedBgm(it.dataset.value);
  $s("bgmPicker").classList.remove("open");
};
$s("bgmList").onscroll = e => {
  const el = e.target;
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 40 && bgmViewLimit < bgmViewItems.length) {
    bgmViewLimit += 150;
    renderBgmListSlice();
  }
};
document.addEventListener("click", e => {
  if (!e.target.closest("#bgmPicker")) $s("bgmPicker").classList.remove("open");
});
$s("bgmPlay").onclick = toggleBgmPreview;
$s("bgmApply").onclick = applyBgmSelection;
$s("bgmImportDir").onclick = () => $s("bgmDir").click();
$s("bgmDir").onchange = selectBgmDir;

// ---------- 右侧菜单伸缩 ----------
function initSections() {
  document.querySelectorAll(".sect").forEach(sec => {
    if (sec.dataset.wrapped) return;
    const key = sec.dataset.sect || "sect";
    const h = sec.querySelector("h3");
    if (!h) return;
    // 已自带 .sect-h 的面板 (中心锚点 / 背景层): 只接管折叠状态, 避免把 h3 二次搬运导致标题行只剩空箭头
    let head = sec.querySelector(":scope > .sect-h");
    let ar, info;
    if (head) {
      ar = head.querySelector(".ar");
      info = head.querySelector(".sect-info");
    } else {
      const body = document.createElement("div");
      body.className = "sect-b";
      while (h.nextSibling) body.appendChild(h.nextSibling);
      sec.appendChild(body);
      head = document.createElement("div");
      head.className = "sect-h";
      ar = document.createElement("span");
      ar.className = "ar";
      info = document.createElement("span");
      info.className = "sect-info";
      info.id = "sectInfo_" + key;
      head.append(ar, h, info);
      sec.insertBefore(head, body);
    }
    sec.dataset.wrapped = "1";
    const stored = localStorage.getItem("bd_sect_" + key);
    const collapsed = stored === null ? key === "bgm" : stored === "1";
    sec.classList.toggle("collapsed", collapsed);
    if (ar) ar.textContent = collapsed ? "▸" : "▾";
    head.onclick = () => {
      const now = sec.classList.toggle("collapsed");
      if (ar) ar.textContent = now ? "▸" : "▾";
      localStorage.setItem("bd_sect_" + key, now ? "1" : "0");
    };
  });
}

// ---------- 草稿箱 / 导入双端 ----------
function collectBody() {
  return {
    map: currentMap,
    layers: MAP.layers,
    sections: { life: MAP.sections.life, portal: MAP.sections.portal, foothold: MAP.sections.foothold,
                seat: MAP.sections.seat, back: MAP.sections.back, ladderRope: MAP.sections.ladderRope },
    info: MAP.sections.info
  };
}
async function saveDraft() {
  if (!MAP) return;
  if (!mapEditable) { toast("只读地图不可保存草稿"); return; }
  const note = ($s("draftNote") || {}).value || "";
  const r = await postJSON("/api/draft/save", Object.assign(collectBody(), { note: note }));
  if (!r.ok) { toast("草稿保存失败: " + (r.error || "?")); return; }
  dirty = false; pendingApply = true; lastDraftFile = r.file; updateTitle();
  renderDrafts(r.drafts);
  $s("draftNote").value = "";
  toast("草稿已保存: " + r.file + " (游戏未改动)");
}
async function applyDouble() {
  if (!mapEditable) { toast("只读地图不可导入双端 (不在自制图清单 scripts/custom_maps.txt)"); return; }
  if (!confirm("把当前编辑内容写入游戏双端 (客户端 img + 服务端 XML)？\n\n· 元素缩放会被烘焙成 acc1 新素材\n· 草稿仍保留，可随时回滚\n· 写入后需重启服务端生效")) return;
  const btn = $s("btnApply"), old = btn.textContent;
  btn.disabled = true; btn.textContent = "写入中...";
  try {
    const r = await postJSON("/api/apply", collectBody());
    if (!r.ok) { toast("导入双端失败: " + (r.error || "?")); return; }
    dirty = false; pendingApply = false; updateTitle();
    toast("已导入双端 (" + r.size + "B" + (r.baked ? " · 烘焙缩放素材 " + r.baked + " 个" : "") + ") — 重启服务端生效");
    await load();
  } catch (e) {
    toast("导入双端失败: " + (e.message || e));
  } finally {
    btn.disabled = !mapEditable; btn.textContent = old;
  }
}
function fmtDraftTime(ts) {
  const d = new Date((ts || 0) * 1000);
  const p = n => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}
function renderDrafts(list) {
  const box = $s("draftList"); if (!box) return;
  box.innerHTML = "";
  if (!list || !list.length) { box.textContent = "暂无草稿 — 改完点“保存草稿”"; return; }
  for (const d of list) {
    const row = document.createElement("div"); row.className = "drow";
    const t = document.createElement("div"); t.className = "dt";
    t.textContent = (d.note ? d.note + " · " : "") + fmtDraftTime(d.ts) + " · 图" + d.map + " · obj" + d.objs + "/tile" + d.tiles + (d.bgm ? " · ♪" + d.bgm : "");
    t.title = d.file + " (" + Math.round((d.size || 0) / 1024) + " KB)";
    const bL = document.createElement("button"); bL.textContent = "载入"; bL.className = "gray";
    bL.onclick = () => loadDraft(d.file);
    const bD = document.createElement("button"); bD.textContent = "删"; bD.className = "red";
    bD.onclick = () => delDraft(d.file);
    row.append(t, bL, bD);
    box.appendChild(row);
  }
}
async function refreshDrafts() {
  try {
    const j = await fetchJSON("/api/drafts?t=" + Date.now());
    renderDrafts(j.drafts);
  } catch (e) { const box = $s("draftList"); if (box) box.textContent = "草稿列表加载失败: " + (e.message || e); }
}
async function loadDraft(file) {
  try {
    const j = await fetchJSON("/api/draft?file=" + encodeURIComponent(file) + "&t=" + Date.now());
    if (dirty && !confirm("当前有未保存修改，载入草稿会覆盖。继续？")) return;
    if (j.map !== currentMap) {
      currentMap = j.map; localStorage.setItem("bd_map", currentMap);
      await load();
    }
    MAP.layers = j.layers || MAP.layers;
    for (const [k, v] of Object.entries(j.sections || {})) if (v) MAP.sections[k] = v;
    sel = null; selBatch = []; dragRect = null; sel = null;
    $s("btnDel").disabled = true; $s("selPrev").style.display = "none";
    $s("props").innerHTML = '<div class="hint">已载入草稿</div>';
    computeMapCenter(); refreshLayerCounts(); initLayerSystem(); refreshBgmUI(); renderTools(); renderAssetArea(); draw();
    dirty = false; pendingApply = true; lastDraftFile = file; updateTitle();
    toast("草稿已载入 (尚未导入双端): " + file);
  } catch (e) { toast("载入草稿失败: " + (e.message || e)); }
}
async function delDraft(file) {
  if (!confirm("删除草稿 " + file + "？")) return;
  try {
    const r = await postJSON("/api/draft/delete", { file });
    renderDrafts(r.drafts);
    if (file === lastDraftFile) {
      lastDraftFile = null;
      if (!dirty) { dirty = true; pendingApply = false; updateTitle(); }
    }
    toast("草稿已删除");
  } catch (e) { toast("删除失败: " + (e.message || e)); }
}
// ---------- 小地图自动生成: 整图场景渲染 → 1/2^mag 缩略 → 叠加立足点/绳梯/传送门 → 写入游戏 ----------
// 一键完成, 进游戏即可看到 (无需二次绘制)。绿点位置取决于 miniMap 的 width/height/centerX/centerY/mag,
// 这里按当前地图实际范围重算, 所以玩家位置始终正确。
function mmSpriteKeys() {
  const keys = new Set();
  const addSet = kind => {
    const m = SPRITES[kind]; if (!m) return;
    for (const [, rec] of Object.entries(m)) keys.add(kind + "/" + rec.png.replace(".png", ""));
  };
  for (const lay of MAP.layers) {
    const ts = lay.info && lay.info.children ? (lay.info.children.find(c => c.name === "tS") || {}).value : null;
    if (ts) addSet("Tile_" + ts);
    for (const e of (lay.obj ? lay.obj.children : [])) { const f = fields(e); if (f.oS) addSet("Obj_" + f.oS); }
  }
  const back = MAP.sections && MAP.sections.back;
  if (back) for (const e of back.children) { const f = fields(e); if (f.bS) addSet("Back_" + f.bS); }
  return [...keys];
}
async function waitImages(keys, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (!keys.some(k => !drawable(IMG[k]))) return true;
    await new Promise(r => setTimeout(r, 120));
  }
  return false;
}
async function regenMinimap() {
  if (!MAP) { toast("请先载入地图"); return; }
  // 0. 画布目标宽度 (可选): mag 是 2 的整数次幂, 只能逼近目标
  let target = +$s("mmSize").value;
  if (!target) target = Math.max(16, Math.min(2000, +$s("mmSizeCustom").value || 300));
  // 1. 世界范围: 用客户端相机取景范围 (info VR, 缺失时已退回立足点包围盒)
  const VR = MAP_VR;
  const W = Math.max(1, Math.round(VR.right - VR.left)), H = Math.max(1, Math.round(VR.bottom - VR.top));
  const mag = Math.max(0, Math.min(7, Math.round(Math.log2(W / target) || 0)));
  const s = 1 / (1 << mag);
  const cw = Math.max(1, Math.ceil(W * s)), ch = Math.max(1, Math.ceil(H * s));
  // 中心点 = 世界矩形中心 (与官方数据一致: 100010000→2738/357, 100020130→1000/357 均为 VR.left+W/2)
  // 客户端绿点公式 mx = (wx-centerX)*s + cw/2, 画布覆盖 [centerX-cw*2^mag/2, centerX+cw*2^mag/2]
  const centerX = Math.round(VR.left + W / 2), centerY = Math.round(VR.top + H / 2);
  // 2. 预载全部需要的精灵集
  setStatus("生成小地图: 准备素材...");
  const keys = [...new Set(mmSpriteKeys())];
  for (const k of keys) ensureSpriteSetLoaded(k.split("/")[0]);
  const ready = await waitImages(keys, 6000);
  // 3. 离屏整图渲染 (背景走游戏视野通道: 虚拟视口=整张地图; 面积上限 3000 万像素防超大图爆内存)
  setStatus("生成小地图: 渲染整图场景...");
  const rz = Math.min(1, Math.sqrt(30e6 / (W * H)));
  const scene = document.createElement("canvas");
  scene.width = Math.max(1, Math.round(W * rz)); scene.height = Math.max(1, Math.round(H * rz));
  const g = scene.getContext("2d");
  const gr = g.createLinearGradient(0, 0, 0, scene.height);
  gr.addColorStop(0, "#7cc0f0"); gr.addColorStop(1, "#bfe3ff");
  g.fillStyle = gr; g.fillRect(0, 0, scene.width, scene.height);
  const saved = { ctx, cv, RCAM, PV, DRAWS };
  try {
    ctx = g; cv = scene;
    PV = { w: W, h: H, scale: 1 };
    RCAM = { x: VR.left, y: VR.top, z: 1, rec: false };
    g.save(); g.scale(rz, rz);
    drawBacks(0); drawMapObjects(false); drawBacks(1);
    g.restore();
  } finally {
    ctx = saved.ctx; cv = saved.cv; RCAM = saved.RCAM; PV = saved.PV; DRAWS = saved.DRAWS;
    draw();
  }
  // 4. 缩略到 1/2^mag + 叠加立足点(黄)/绳梯(紫)/传送门(红) — 配色与客户端小地图一致
  const mini = document.createElement("canvas");
  mini.width = cw; mini.height = ch;
  const mg = mini.getContext("2d");
  mg.imageSmoothingEnabled = true; mg.imageSmoothingQuality = "high";
  mg.drawImage(scene, 0, 0, cw, ch);
  const w2m = (x, y) => [(x - centerX) * s + cw / 2, (y - centerY) * s + ch / 2];
  mg.lineWidth = 1; mg.lineCap = "round";
  mg.strokeStyle = "#ffff99";
  walkFhNodes((node, list, f) => {
    if (f.x1 === undefined) return;
    const [ax, ay] = w2m(f.x1, f.y1), [bx, by] = w2m(f.x2, f.y2);
    mg.beginPath(); mg.moveTo(ax + .5, ay + .5); mg.lineTo(bx + .5, by + .5); mg.stroke();
  });
  const lr = MAP.sections && MAP.sections.ladderRope;
  if (lr) {
    mg.strokeStyle = "#bb77dd";
    for (const n of lr.children || []) {
      const f = fields(n);
      if (f.x === undefined || f.y1 === undefined) continue;
      const [x, y1] = w2m(+f.x, +f.y1), [, y2] = w2m(+f.x, +f.y2);
      mg.beginPath(); mg.moveTo(x + .5, y1 + .5); mg.lineTo(x + .5, y2 + .5); mg.stroke();
    }
  }
  const ps = MAP.sections && MAP.sections.portal;
  if (ps) for (const n of ps.children || []) {
    const f = fields(n);
    if (f.x === undefined || f.y === undefined) continue;
    const [x, y] = w2m(+f.x, +f.y);
    mg.fillStyle = String(f.pt) === "0" ? "#ff4444" : "#ff9955";
    mg.beginPath(); mg.arc(x + .5, y + .5, String(f.pt) === "0" ? 1.8 : 1.2, 0, Math.PI * 2); mg.fill();
  }
  // 5. 写入游戏 (后端: wzimg 更新 miniMap 整数 → wzcli addcanvas 替换画布 → 同步服务端 XML)
  setStatus("生成小地图: 写入游戏文件...");
  const r = await fetch("/api/minimap/regen", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ map: currentMap, png: mini.toDataURL("image/png").split(",")[1],
                           width: W, height: H, centerX, centerY, mag })
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok && j.ok) {
    toast(`小地图已写入游戏: 画布 ${cw}×${ch} · mag=${mag} → 1/${1 << mag}` +
          (cw <= 300 ? " · ≤300px 游戏内整图常显不滚动" : " · 宽度>300, 游戏内窗口可能裁剪滚动") +
          (ready ? "" : " (部分素材未就绪, 画面可能不全)") + " · 重新进图即可看到");
    setStatus("小地图已生成: 画布 " + cw + "×" + ch + " · mag=" + mag +
              " · 世界 " + W + "×" + H + " · center=(" + centerX + "," + centerY + ")");
  } else {
    toast("生成失败: " + (j.error || ("HTTP " + r.status)));
    setStatus("");
  }
}
$s("btnDraftSave").onclick = saveDraft;
$s("btnApply").onclick = applyDouble;
$s("btnReload").onclick = () => location.reload();
$s("btnRegenMini").onclick = () => regenMinimap().catch(e => { toast("生成失败: " + (e.message || e)); setStatus(""); });
$s("mmSize").onchange = e => { $s("mmSizeCustom").style.display = +e.target.value ? "none" : "inline-block"; };
$s("btnPreview").className = previewOn ? "green on" : "gray";
$s("btnPreview").onclick = () => {
  previewOn = !previewOn;
  $s("btnPreview").className = previewOn ? "green on" : "gray";
  setStatus(previewOn ? "游戏视野预览: 开 (框内=游戏实际画面, 相机已夹紧; 拖动取景框移动, 双击复位)" : "游戏视野预览: 关");
  draw();
};
$s("pvRes").onchange = e => {
  const [w, h] = e.target.value.split("x").map(Number);
  // 切换分辨率时保持取景框中心不动 (用等比缩放后的显示尺寸夹紧)
  const old = previewLayout();
  const cx0 = old.fx + old.fw / 2, cy0 = old.fy + old.fh / 2;
  previewRes = { w, h };
  computeMapCenter();   // 主视图背景锚定相机随分辨率更新
  if (previewOn) {
    const lay = previewLayout();
    previewPos = {
      x: Math.max(0, Math.min(cv.width - lay.fw, Math.round(cx0 - lay.fw / 2))),
      y: Math.max(0, Math.min(cv.height - lay.fh, Math.round(cy0 - lay.fh / 2)))
    };
  }
  draw();
};
// 中心锚点: 手动锚定 / 画布点选 / 恢复自动 / 显示开关
$s("btnCenterApply").onclick = () => {
  const x = +$s("centerX").value, y = +$s("centerY").value;
  if (!Number.isFinite(x) || !Number.isFinite(y)) { toast("请输入有效的中心坐标"); return; }
  centerPickMode = false;
  setCenterOverride(Math.round(x), Math.round(y));
  toast("中心锚点已设为 (" + Math.round(x) + ", " + Math.round(y) + ")");
};
$s("btnCenterPick").onclick = () => {
  centerPickMode = !centerPickMode;
  setBanner(centerPickMode ? "🎯 中心锚点: 点击画布任意位置设为新中心 (ESC=取消)" : null);
  refreshCenterUI();
};
$s("btnCenterAuto").onclick = () => {
  centerPickMode = false;
  setBanner(null);
  setCenterOverride(null, null);
  toast("中心锚点已恢复自动 (" + MAP_CENTER.x + ", " + MAP_CENTER.y + ")");
};
$s("btnCenterGo").onclick = () => {
  view.x = MAP_CENTER.x - cv.width / view.z / 2;
  view.y = MAP_CENTER.y - cv.height / view.z / 2;
  draw();
};
$s("btnCenterToggle").onclick = () => {
  showCenterAnchor = !showCenterAnchor;
  localStorage.setItem("bd_show_center", showCenterAnchor ? "1" : "0");
  refreshCenterUI(); draw();
};
// 背景层逐层显隐: 仅主视图; 游戏视野预览按客户端渲染全部层
$s("btnBackAll").onclick = () => {
  hiddenBack.clear(); saveHiddenBack(); renderBackLayerPanel(); draw();
  toast("背景层已全部显示");
};
$s("btnBackGame").onclick = () => {
  previewOn = true;
  $s("btnPreview").className = "green on";
  setStatus("游戏视野预览: 开 (框内=游戏实际画面, 全部背景层)");
  draw();
};
$s("btnDel").onclick = delSel;
$s("btnMapCanvases").onclick = () => window.open("/maps.html?map=" + encodeURIComponent(currentMap), "_blank");
$s("speedRange").oninput = e => { animSpeed = +e.target.value; $s("speedVal").textContent = animSpeed.toFixed(1) + "x"; };

// ---------- 地图选择器 ----------
$s("btnLoadMap").onclick = () => {
  const v = $s("mapInput").value.trim();
  if (!/^\d{9}$/.test(v)) { toast("请输入 9 位地图 id"); return; }
  if (dirty && !confirm("当前地图有未保存修改, 切换将丢失。继续?")) return;
  currentMap = v;
  localStorage.setItem("bd_map", v);
  cancelPlace();
  sel = null; selBatch = []; dragRect = null;
  load();
};
async function buildMapSelector() {
  try {
    const j = await fetchJSON("/api/maps");
    const dl = $s("mapList");
    dl.innerHTML = "";
    for (const id of j.maps) {
      const o = document.createElement("option");
      o.value = id;
      dl.appendChild(o);
    }
  } catch (e) { /* 选择列表失败不影响编辑 */ }
}
function updateMapBadge() {
  $s("mapBadge").textContent = currentMap + (mapEditable ? " (可编辑)" : " (只读 · 不在自制图清单)");
  $s("mapInput").value = currentMap;
  $s("btnApply").disabled = !mapEditable;
  $s("btnDraftSave").disabled = !mapEditable;
  $s("btnApply").title = mapEditable ? "把当前编辑写入客户端 img + 服务端 XML" : "只读地图不可导入双端";
  updateTitle();
}

// ---------- 侧边栏收起 ----------
let panelCollapsed = localStorage.getItem("bd_panel_hidden") === "1";
function syncCanvasSize() {
  // 画布尺寸始终跟随 #left 的实际宽度, 避免收起/展开侧边栏后残留黑边
  cv.width = Math.max(300, $s("left").clientWidth || innerWidth - (panelCollapsed ? 0 : 320));
  cv.height = innerHeight;
}
function applyPanel() {
  document.body.classList.toggle("pv-collapsed", panelCollapsed);
  const t = $s("panelToggle");
  t.textContent = panelCollapsed ? "«" : "»";
  t.title = panelCollapsed ? "展开侧边栏" : "收起侧边栏";
  syncCanvasSize();
  previewPos = null;   // 画布尺寸变化 → 取景框回中铺满
  draw();
}
$s("panelToggle").onclick = () => {
  panelCollapsed = !panelCollapsed;
  localStorage.setItem("bd_panel_hidden", panelCollapsed ? "1" : "0");
  applyPanel();
};

// ---------- 已导入素材浏览 (acc1/custom/*, 启动即列出; 含杭州包 hz*) ----------
function renderImportedView(pickCat) {
  const sel = $s("impView"), grid = $s("impGrid");
  const src = SPRITES["Obj_acc1"] || {};
  const cats = {};
  for (const k of Object.keys(src)) {
    if (!k.startsWith("acc1/custom/")) continue;
    const cat = k.split("/")[2];
    (cats[cat] = cats[cat] || []).push(k);
  }
  const names = Object.keys(cats).sort();
  sel.innerHTML = "";
  for (const c of ["全部", ...names]) {
    const o = document.createElement("option");
    o.value = c;
    o.textContent = c === "全部" ? "全部 (" + names.reduce((s, n) => s + cats[n].length, 0) + ")" : c + " (" + cats[c].length + ")";
    sel.appendChild(o);
  }
  sel.onchange = () => {
    const v = sel.value;
    const keys = (v === "全部" ? names : [v]).flatMap(n => cats[n] || []).sort();
    grid.innerHTML = "";
    for (const k of keys) {
      const rec = src[k];
      if (!rec || !rec.png) continue;
      const key = "Obj_acc1/" + rec.png.replace(".png", "");
      if (!IMG[key]) {
        const imc = new Image();
        imc.src = "sprites/Obj_acc1/" + rec.png;
        IMG[key] = imc;
      }
      const im = document.createElement("img");
      im.src = "sprites/Obj_acc1/" + rec.png;
      im.title = k + " — 点击后画布放置";
      im.onclick = () => {
        const parts = k.split("/");           // acc1/custom/<分类>/<objN>/<frame>
        setPlaceMode({ type: "obj", oS: parts[0], l0: parts[1], l1: parts[2], l2: parts[3], label: "导入素材 " + k + " → 层" + objTarget });
      };
      grid.appendChild(im);
    }
    if (!keys.length) grid.innerHTML = '<span class="hint">无</span>';
  };
  sel.value = (pickCat && cats[pickCat]) ? pickCat : "全部";
  sel.onchange();
}

// ---------- 素材导入 (PNG → acc1/custom/<分类>, 导入时可选缩放) ----------
function imageFileToB64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result.split(",")[1]);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
}
function loadImageFile(f) {
  return new Promise((res, rej) => {
    const im = new Image(), u = URL.createObjectURL(f);
    im.onload = () => { URL.revokeObjectURL(u); res(im); };
    im.onerror = e => { URL.revokeObjectURL(u); rej(e); };
    im.src = u;
  });
}
// 按百分比/最大边缩放 PNG (canvas), 返回 {b64, ow, oh, w, h}
async function preparePng(file, pct, maxEdge) {
  const im = await loadImageFile(file);
  const ow = im.naturalWidth, oh = im.naturalHeight;
  let factor = Math.max(0.01, Math.min(5, pct / 100));
  if (maxEdge > 0) factor = Math.min(factor, maxEdge / Math.max(ow, oh));
  const w = Math.max(1, Math.round(ow * factor)), h = Math.max(1, Math.round(oh * factor));
  let blob = file;
  if (w !== ow || h !== oh) {
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const g = c.getContext("2d");
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = "high";
    g.drawImage(im, 0, 0, w, h);
    blob = await new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error("canvas toBlob 失败")), "image/png"));
  }
  return { b64: await imageFileToB64(blob), ow, oh, w, h };
}
$s("impBtn").onclick = async () => {
  const fi = $s("impFile");
  const files = Array.from(fi.files || []);
  if (!files.length) { toast("先选择 PNG 文件 (可多选)"); return; }
  const cat = ($s("impCat").value.trim() || "art").replace(/[^a-zA-Z0-9_-]/g, "") || "art";
  const pct = Math.max(1, Math.min(500, +$s("impScale").value || 100));
  const maxEdge = Math.max(0, Math.round(+$s("impMax").value || 0));
  const rd = [], notes = [];
  $s("impStatus").textContent = "处理 " + files.length + " 张...";
  try {
    for (const f of files) {
      const p = await preparePng(f, pct, maxEdge);
      rd.push(p.b64);
      notes.push(p.ow + "×" + p.oh + " → " + p.w + "×" + p.h);
    }
  } catch (e) { $s("impStatus").textContent = "图片处理失败: " + (e.message || e); return; }
  $s("impStatus").textContent = "上传中 " + rd.length + " 张...";
  let r;
  try {
    r = await postJSON("/api/custom/upload", { category: cat, pngs: rd });
  } catch (e) { $s("impStatus").textContent = "上传失败: " + (e.message || e); return; }
  if (!r.ok) { $s("impStatus").textContent = "导入失败: " + (r.error || "?"); return; }
  $s("impStatus").textContent = "✅ 已导入 " + rd.length + " 张 → acc1/custom/" + cat + " (" + notes.join("; ") + ")";
  // 合并进内存精灵表并刷新浏览 (renderImportedView 内含 IMG 预载)
  SPRITES["Obj_acc1"] = Object.assign(SPRITES["Obj_acc1"] || {}, r.manifest);
  renderImportedView(cat);
  toast("已导入 " + rd.length + " 张素材");
  draw();
};

// ---------- 鼠标交互 ----------
syncCanvasSize();
addEventListener("resize", () => { syncCanvasSize(); previewPos = null; draw(); });

cv.addEventListener("wheel", e => {
  e.preventDefault();
  const [px, py] = evPos(e);
  const [wx, wy] = S2W(px, py);
  view.z *= e.deltaY < 0 ? 1.12 : 1 / 1.12;
  view.z = Math.max(0.15, Math.min(3, view.z));
  view.x = wx - px / view.z; view.y = wy - py / view.z;
  draw();
}, { passive: false });

cv.addEventListener("contextmenu", e => {
  e.preventDefault();
  if (placeMode) { cancelPlace(); hideCtxMenu(); setStatus("已取消放置"); return; }
  const [px, py] = evPos(e);
  const [wx, wy] = worldPosAt(px, py);
  const hit = pick(wx, wy);
  if (hit && hit.entry) {
    select(hit);   // 右键命中元素 = 选中它并弹出层级菜单 (置于顶层/上移/下移/置于底层)
    setStatus("已选中 " + hit.type + " · " + hit.entry.name + " — 右键菜单可调层级");
    showCtxMenu(e.clientX, e.clientY, hit.entry);
  } else {
    hideCtxMenu();
    setStatus("已取消放置");
  }
});
addEventListener("mousedown", e => { if (!e.target || !e.target.closest || !e.target.closest("#ctxMenu")) hideCtxMenu(); }, true);
addEventListener("wheel", () => hideCtxMenu(), { passive: true });

// 预览取景框: 框内按下=拖动取景框; 双击=复位到画布中央
function pvFrameHit(px, py) {
  if (!previewOn) return false;
  const { fx, fy, fw, fh } = previewLayout();
  return px >= fx && px <= fx + fw && py >= fy && py <= fy + fh;
}
cv.addEventListener("dblclick", e => {
  if (!placeMode && toolMode === "select" && pvFrameHit(...evPos(e))) { previewPos = null; draw(); }
});

cv.addEventListener("mousedown", e => {
  if (e.button === 2) return;                    // 右键只取消 (contextmenu)
  if (e.button === 1 || spaceDown) {
    const [px, py] = evPos(e);
    drag = { mode: "pan", cx: e.clientX, cy: e.clientY, vx: view.x, vy: view.y };
    return;
  }
  if (e.button !== 0) return;
  const [px, py] = evPos(e);
  // 预览取景框只在"选择"模式下用于拖动; 放置素材/画线工具时框内点击照常生效
  if (pvFrameHit(px, py) && !placeMode && toolMode === "select") {
    const { fx, fy } = previewLayout();
    drag = { mode: "pvdrag", dx: px - fx, dy: py - fy };
    return;
  }
  // 框内坐标按预览游戏相机换算 (框内显示的是游戏画面), 框外按编辑主视图世界坐标
  let wx, wy;
  if (pvFrameHit(px, py)) {
    const lay = previewLayout(), cam = previewCameraState();
    wx = cam.camX + (px - lay.fx) / lay.scale;
    wy = cam.camY + (py - lay.fy) / lay.scale;
  } else {
    [wx, wy] = S2W(px, py);
  }
  if (centerPickMode) {
    centerPickMode = false;
    setBanner(null);
    setCenterOverride(Math.round(wx), Math.round(wy));
    toast("中心锚点已设为 (" + Math.round(wx) + ", " + Math.round(wy) + ")");
    return;
  }
  if (placeMode && placeMode.type === "tile" && tileBoxOn && activeLayer === "tile") {
    // 框选铺地板: 拖框, 松开时按框选矩形生成整片地板 (风格沿用当前选中的地板块)
    drag = { mode: "tilebox" };
    dragRect = { x0: wx, y0: wy, x1: wx, y1: wy };
    return;
  }
  if (placeMode) { placeAsset(wx, wy, e.shiftKey, previewOn && pvFrameHit(px, py)); return; }
  if (toolMode === "fh") {
    if (!fhDraft) { fhDraft = { x: Math.round(wx), y: Math.round(wy) }; setStatus("立足点起点 (" + fhDraft.x + "," + fhDraft.y + ") — 点第二个端点"); }
    else {
      const fh = MAP.sections.foothold;
      const page = fh.children[0];
      const grp = page.children[page.children.length - 1];
      let maxn = 0;
      for (const g of page.children) for (const n of g.children) maxn = Math.max(maxn, +n.name || 0);
      const entry = { kind: "sub", name: String(maxn + 1), children: [
        { kind: "int", name: "x1", value: fhDraft.x }, { kind: "int", name: "y1", value: fhDraft.y },
        { kind: "int", name: "x2", value: Math.round(wx) }, { kind: "int", name: "y2", value: Math.round(wy) },
        { kind: "int", name: "prev", value: 0 }, { kind: "int", name: "next", value: 0 }] };
      grp.children.push(entry);
      pushHistory({ type: "add", list: grp.children, entry });
      refreshLayerCounts(); renderLayerPanel();
      setStatus("立足点已添加 (" + entry.name + ")");
      fhDraft = null; setBanner("📏 画立足点: 单击第一个端点 → 再单击第二个端点 (ESC=结束)");
      draw();
    }
    return;
  }
  if (toolMode === "ladder" || toolMode === "rope") {
    if (!ropeDraft) { ropeDraft = { x: Math.round(wx), y: Math.round(wy) }; setStatus("上端 (" + ropeDraft.x + "," + ropeDraft.y + ") — 点下端"); }
    else {
      const lr = MAP.sections.ladderRope;
      if (!lr) { toast("地图无 ladderRope 节点"); ropeDraft = null; return; }
      const entry = { kind: "sub", name: nextEntryName(lr.children, 1), children: [
        { kind: "int", name: "l", value: toolMode === "ladder" ? 1 : 0 },
        { kind: "int", name: "uf", value: 1 }, { kind: "int", name: "x", value: ropeDraft.x },
        { kind: "int", name: "y1", value: ropeDraft.y }, { kind: "int", name: "y2", value: Math.round(wy) },
        { kind: "int", name: "page", value: 2 }] };
      lr.children.push(entry);
      pushHistory({ type: "add", list: lr.children, entry });
      refreshLayerCounts(); renderLayerPanel();
      setStatus((toolMode === "ladder" ? "梯子" : "绳索") + " 已添加");
      ropeDraft = null; setBanner(toolMode === "ladder" ? "🪜 画梯子: 单击上端 → 再单击下端 (ESC=结束)" : "🪢 画绳索: 单击上端 → 再单击下端 (ESC=结束)");
      draw();
    }
    return;
  }
  const hit = pick(wx, wy);
  if (hit) {
    if (selBatch.length && !selBatch.some(b => b.entry === hit.entry)) selBatch = [];
    sel = hit;
    const f = fields(hit.entry);
    const item = buildDragItem(hit.entry, f, wx, wy, px, py);
    drag = { mode: "move", items: [item], sx: px, sy: py, moved: false };
    if (selBatch.length && selBatch.some(b => b.entry === hit.entry))
      drag.items = selBatch.map(b => buildDragItem(b.entry, fields(b.entry), wx, wy, px, py));
    drag.sx = px; drag.sy = py; drag.moved = false;
    showProps();
    $s("btnDel").disabled = false;   // 点击选中已有元素也能点按钮删 (此前只有放置/框选后才会启用)
  } else {
    sel = null; selBatch = [];
    $s("btnDel").disabled = true;
    $s("selPrev").style.display = "none";
    $s("props").innerHTML = '<div class="hint">拖动框选元素 / 点击选择 (限激活层)</div>';
    drag = { mode: "rect", x0: wx, y0: wy };
    dragRect = { x0: wx, y0: wy, x1: wx, y1: wy };
  }
  draw();
});

// 拖拽项: 依据条目类型决定移动语义 (普通=世界坐标, 背景=屏幕锚点, 立足点=整体平移, 绳梯=平移)
function buildDragItem(entry, f, wx, wy, px, py) {
  const k = dragKindOf(entry, f);
  if (k === "back") return { entry, kind: "back", bx: +f.x || 0, by: +f.y || 0, spx: px, spy: py };
  if (k === "fh") return { entry, kind: "fh", old: { x1: f.x1, y1: f.y1, x2: f.x2, y2: f.y2 }, wx, wy };
  if (k === "lr") return { entry, kind: "lr", old: { x: f.x, y1: f.y1, y2: f.y2 }, wx, wy };
  return { entry, kind: "world", gdx: wx - (+f.x || 0), gdy: wy - (+f.y || 0), oldX: +f.x || 0, oldY: +f.y || 0 };
}
function dragKindOf(entry, f) {
  if (f.x1 !== undefined && f.y1 !== undefined && f.x2 !== undefined) return "fh";
  if (f.y1 !== undefined && f.y2 !== undefined && f.x !== undefined && f.l !== undefined) return "lr";
  const back = MAP.sections && MAP.sections.back;
  if (back && back.children.includes(entry)) return "back";
  return "world";
}

addEventListener("mousemove", e => {
  // 预览框悬停光标反馈 (不占用拖拽状态)
  if (!drag && previewOn) {
    const [px, py] = evPos(e);
    cv.style.cursor = pvFrameHit(px, py) ? "move" : "crosshair";
  }
  if (!drag) return;
  if (drag.mode === "pan") {
    view.x = drag.vx - (e.clientX - drag.cx) / view.z;
    view.y = drag.vy - (e.clientY - drag.cy) / view.z;
  } else if (drag.mode === "pvdrag") {
    const [px, py] = evPos(e);
    const lay = previewLayout();
    previewPos = {
      x: Math.max(0, Math.min(cv.width - lay.fw, px - drag.dx)),
      y: Math.max(0, Math.min(cv.height - lay.fh, py - drag.dy))
    };
  } else if (drag.mode === "move") {
    const [px, py] = evPos(e);
    if (!drag.moved) {   // 按下后移动 <3px 视为单击, 不触发移动/吸附 (避免误触挪动元素)
      if (Math.hypot(px - drag.sx, py - drag.sy) < 3) return;
      drag.moved = true;
    }
    const [wx, wy] = S2W(px, py);
    // 1) 先算原始新位置
    for (const it of drag.items) {
      if (it.kind === "back") {
        // 背景主视图按世界坐标锚定: 画布像素位移 / view.z = 世界位移
        it._raw = { kind: "back", x: it.bx + (px - it.spx) / view.z, y: it.by + (py - it.spy) / view.z };
      } else if (it.kind === "fh") {
        const dx = wx - it.wx, dy = wy - it.wy;
        it._raw = { kind: "fh", x1: it.old.x1 + dx, y1: it.old.y1 + dy, x2: it.old.x2 + dx, y2: it.old.y2 + dy };
      } else if (it.kind === "lr") {
        const dx = wx - it.wx, dy = wy - it.wy;
        it._raw = { kind: "lr", x: it.old.x + dx, y1: it.old.y1 + dy, y2: it.old.y2 + dy };
      } else {
        it._raw = { kind: "world", x: wx - it.gdx, y: wy - it.gdy };
      }
    }
    // 2) 磁性吸附 (仅鼠标拖动; 属性面板输入坐标不走这里)
    let sdx = 0, sdy = 0;
    if (snapOn && drag.items.length) {
      const primary = drag.items.find(it => it.kind === "world" || it.kind === "back");
      if (primary && (activeLayer === "obj" || activeLayer === "tile" || activeLayer === "life" ||
                      activeLayer === "portal" || activeLayer === "back" || activeLayer === "front")) {
        const type = activeLayer === "front" ? "back" : activeLayer;
        const r = primary._raw;
        const fRaw = Object.assign({}, fields(primary.entry));
        if (r.kind === "back") { fRaw.x = r.x; fRaw.y = r.y; }
        else { fRaw.x = r.x; fRaw.y = r.y; }
        const lay = (type === "tile") ? layerOfEntry(primary.entry) : null;
        const box = worldBox(type, primary.entry, fRaw, lay);
        const exclude = new Set(drag.items.map(it => it.entry));
        const targets = collectSnapTargets(type, exclude, box);
        [sdx, sdy] = snapBoxDelta(box, targets, snapThresholdWorld(), [r.x, r.y]);
      }
    }
    // 3) 应用 (吸附位移统一加到所有拖动项, 保持多选相对位置)
    for (const it of drag.items) {
      const r = it._raw;
      if (r.kind === "back" || r.kind === "world") {
        setField(it.entry, "x", r.x + sdx, "int");
        setField(it.entry, "y", r.y + sdy, "int");
      } else if (r.kind === "fh") {
        setField(it.entry, "x1", r.x1 + sdx, "int"); setField(it.entry, "y1", r.y1 + sdy, "int");
        setField(it.entry, "x2", r.x2 + sdx, "int"); setField(it.entry, "y2", r.y2 + sdy, "int");
      } else {
        setField(it.entry, "x", r.x + sdx, "int");
        setField(it.entry, "y1", r.y1 + sdy, "int"); setField(it.entry, "y2", r.y2 + sdy, "int");
      }
    }
  } else if (drag.mode === "rect" || drag.mode === "tilebox") {
    const [px, py] = evPos(e);
    const [wx, wy] = worldPosAt(px, py);
    dragRect.x1 = wx; dragRect.y1 = wy;
  }
  requestAnimationFrame(() => draw());
});

addEventListener("mouseup", e => {
  if (!drag) return;
  if (drag.mode === "tilebox") {
    const [px, py] = evPos(e);
    const [wx, wy] = worldPosAt(px, py);
    const r = dragRect ? { x0: dragRect.x0, y0: dragRect.y0, x1: wx, y1: wy } : null;
    const pm = placeMode;
    dragRect = null; drag = null;
    if (r && pm && pm.type === "tile") {
      fillTileBox(pm.ref, r);
      draw();
    } else { draw(); }
    return;
  }
  if (drag.mode === "rect") {
    const [px, py] = evPos(e);
    const [wx, wy] = worldPosAt(px, py);
    dragRect.x1 = wx; dragRect.y1 = wy;
    selBatch = collectRect();
    sel = null;
    $s("btnDel").disabled = selBatch.length === 0;
    setStatus("框选 " + selBatch.length + " 个 — 整体拖动 / DEL 删除 / 点击空白取消");
    if (selBatch.length) sel = { type: "batch", entry: null };
    dragRect = null;   // 选中/框选不是修改, 不标脏 (原先在空白处点一下也会把图标成"未保存")
  } else if (drag.mode === "move") {
    let lifeSnapped = false;
    const movItems = [];
    for (const it of drag.items) {
      const f = fields(it.entry);
      if (it.kind === "world" && (f.type === "m" || f.type === "n")) {
        const snap = findFoothold(f.x, f.y);
        if (snap) {
          setField(it.entry, "cy", snap.y, "int");
          setField(it.entry, "fh", snap.fh, "int");
          setField(it.entry, "y", snap.y, "int");
          lifeSnapped = true;
        }
      }
      const nf = fields(it.entry);
      let old, nw;
      if (it.kind === "fh") {
        old = { x1: it.old.x1, y1: it.old.y1, x2: it.old.x2, y2: it.old.y2 };
        nw = { x1: nf.x1, y1: nf.y1, x2: nf.x2, y2: nf.y2 };
      } else if (it.kind === "lr") {
        old = { x: it.old.x, y1: it.old.y1, y2: it.old.y2 };
        nw = { x: nf.x, y1: nf.y1, y2: nf.y2 };
      } else if (it.kind === "back") {
        old = { x: it.bx, y: it.by };   // 背景是屏幕锚点: 旧值取按下时的锚点 (原先取 oldX=undefined, 撤销拖动不生效)
        nw = { x: +nf.x || 0, y: +nf.y || 0 };
      } else {
        old = { x: it.oldX, y: it.oldY };
        nw = { x: +nf.x || 0, y: +nf.y || 0 };
      }
      movItems.push({ entry: it.entry, old, new: nw });
    }
    // 只是单击选中 (没有任何字段变化) 就不入历史: 否则会白白吃掉一次 Ctrl+Z、清空重做栈、把图标成未保存
    if (movItems.some(it => JSON.stringify(it.old) !== JSON.stringify(it.new)))
      pushHistory({ type: "move", items: movItems });
    if (lifeSnapped) toast("life 已自动吸附立足点");
    drag.items = [];
    if (sel && sel.entry) showProps();
  }
  drag = null;
  draw();
});

function collectRect() {
  const [x0, x1] = [Math.min(dragRect.x0, dragRect.x1), Math.max(dragRect.x0, dragRect.x1)];
  const [y0, y1] = [Math.min(dragRect.y0, dragRect.y1), Math.max(dragRect.y0, dragRect.y1)];
  const out = [];
  const layer = activeLayer;
  if (layer === "back" || layer === "front") {
    const front = layer === "front" ? 1 : 0;
    const [sa, sb] = W2S(x0, y0), [sc, sd] = W2S(x1, y1);
    const sx0 = Math.min(sa, sc), sx1 = Math.max(sa, sc), sy0 = Math.min(sb, sd), sy1 = Math.max(sb, sd);
    for (const d of DRAWS.back) {
      if (d.front !== front) continue;
      if (d.sx + d.w >= sx0 && d.sx <= sx1 && d.sy + d.h >= sy0 && d.sy <= sy1) {
        const back = MAP.sections.back;
        out.push({ list: back.children, idx: back.children.indexOf(d.entry), entry: d.entry, type: layer });
      }
    }
    return out;
  }
  if (layer === "tile" || layer === "obj") {
    const secName = layer;
    for (const lay of MAP.layers) {
      if (secName === "obj" && !objLayerShown(lay.name)) continue;
      const c = lay[secName]; if (!c) continue;
      c.children.forEach((en, i) => {
        const f = fields(en);
        if (f.x !== undefined && f.x >= x0 - 50 && f.x <= x1 + 50 && f.y >= y0 - 50 && f.y <= y1 + 50)
          out.push({ list: c.children, idx: i, entry: en, type: secName });
      });
    }
    return out;
  }
  if (layer === "life" || layer === "portal") {
    const c = MAP.sections[layer]; if (!c) return out;
    c.children.forEach((en, i) => {
      const f = fields(en);
      if (f.x !== undefined && f.x >= x0 && f.x <= x1 && f.y >= y0 && f.y <= y1)
        out.push({ list: c.children, idx: i, entry: en, type: layer });
    });
    return out;
  }
  if (layer === "guide") {
    const fh = MAP.sections.foothold;
    if (fh) walkFhNodes((n, list, f) => {
      const mx = (f.x1 + f.x2) / 2, my = (f.y1 + f.y2) / 2;
      if (mx >= x0 && mx <= x1 && my >= y0 && my <= y1)
        out.push({ list, idx: list.indexOf(n), entry: n, type: "guide-fh" });
    });
    const lr = MAP.sections.ladderRope;
    if (lr) lr.children.forEach((en, i) => {
      const f = fields(en);
      if (f.x !== undefined && f.x >= x0 && f.x <= x1 && f.y1 >= y0 && f.y2 <= y1)
        out.push({ list: lr.children, idx: i, entry: en, type: "guide-lr" });
    });
  }
  return out;
}

// ---------- 键盘 ----------
addEventListener("keydown", e => {
  const typing = document.activeElement && document.activeElement.tagName === "INPUT";
  if (e.code === "Space" && !typing) { spaceDown = true; e.preventDefault(); }
  if (e.ctrlKey && e.key.toLowerCase() === "s" && MAP) { e.preventDefault(); saveDraft(); return; }
  if (typing) return;
  if (e.ctrlKey && e.key.toLowerCase() === "c") {
    if ((sel && sel.entry) || selBatch.length) { e.preventDefault(); copySel(); }
    return;
  }
  if (e.ctrlKey && e.key.toLowerCase() === "x") {
    if ((sel && sel.entry) || selBatch.length) { e.preventDefault(); copySel(); delSel(); }
    return;
  }
  if (e.ctrlKey && e.key.toLowerCase() === "v") { e.preventDefault(); pasteClip(); return; }
  if (e.key === "Delete" && (sel || selBatch.length)) delSel();
  if (e.key === "Escape") {
    hideCtxMenu();
    if (centerPickMode) { centerPickMode = false; setBanner(null); refreshCenterUI(); setStatus("已取消锚定"); }
    else if (placeMode || fhDraft || ropeDraft) { cancelPlace(); setStatus("已取消放置/绘制"); }
    else { selBatch = []; sel = null; dragRect = null; $s("btnDel").disabled = true; $s("selPrev").style.display = "none"; $s("props").innerHTML = '<div class="hint">点击画布中的元素 / 拖空白框选</div>'; }
    draw();
  }
  if (e.ctrlKey && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); }
  if (e.ctrlKey && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
});
addEventListener("keyup", e => { if (e.code === "Space") spaceDown = false; });
addEventListener("beforeunload", e => {
  if (dirty) { e.preventDefault(); e.returnValue = ""; }
});

// ---------- 启动 ----------
initSections();
fillLayerSelect($s("impLayer"));
load();
loadBgmList();
buildMapSelector();
refreshDrafts();
