// maps.js - 小地图 / 大地图 Canvas 绘制画布 (只读游戏数据, 不写回)
(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const S = {
    mapId: "100010000",
    tab: "mini",
    mini: null, mapData: null, miniImg: null, regen: null,
    miniMode: "original", miniZoom: 0, miniFit: 1,
    miniLayers: { fh: false, lr: false, portal: false, vr: false, grid: false },
    player: { x: 0, y: 0 }, miniDrag: false, hover: null,
    world: null, region: null, worldZoom: 1, worldPan: { x: 0, y: 0 },
    worldDrag: null, selectedSpot: -1, found: null,
    worldHoverLink: -1, worldSelLink: -1,
    wedit: { on: false, drag: null, pending: null, sel: null },   // 大地图编辑模式
    imgs: new Map(), readyImgs: new Map(), normalImgs: new Map(),
  };

  function toast(msg) {
    const t = $("toast");
    t.textContent = msg; t.style.display = "block";
    clearTimeout(toast._t); toast._t = setTimeout(() => t.style.display = "none", 2600);
  }
  function fields(node) {
    const o = {};
    for (const c of (node && node.children) || []) {
      if (c.kind === "vector") o[c.name] = c.value;
      else if (c.value !== undefined) o[c.name] = c.value;
    }
    return o;
  }
  const IMG_VER = {};  // 上传/替换后按 URL 记录版本号, getImg 加 ?v= 绕过浏览器缓存
  function getImg(url) {
    if (!url) return Promise.resolve(null);
    if (S.imgs.has(url)) return S.imgs.get(url);
    const p = new Promise(resolve => {
      const im = new Image();
      im.onload = () => { S.readyImgs.set(url, im); resolve(im); };
      im.onerror = () => resolve(null);
      im.src = url + (IMG_VER[url] ? (url.includes("?") ? "&" : "?") + "v=" + IMG_VER[url] : "");
    });
    S.imgs.set(url, p);
    return p;
  }
  function evictImg(url) {  // 图片文件内容已变: 清 JS 缓存并升版本号, 下次取图绕过 HTTP 缓存
    if (!url) return;
    S.imgs.delete(url); S.readyImgs.delete(url); S.normalImgs.delete(url);
    IMG_VER[url] = Date.now();
  }
  async function loadImage(url) { return getImg(url); }
  const getJSON = async url => {
    const r = await fetch(url);
    if (!r.ok) throw new Error(url + " → " + r.status);
    return r.json();
  };
  const postJSON = async (url, body) => {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.ok === false) throw new Error(d.error || (url + " → " + r.status));
    return d;
  };

  // ------------------------------------------------------------------ 小地图

  function w2m(x, y) {
    const mm = S.mini;
    const s = mm.scale || 1 / (1 << (mm.mag || 4));
    // v83 客户端约定: 画布左上角世界坐标 = (-centerX, -centerY), 黄点 = (世界坐标 + centerX/centerY) / 2^mag
    return [(x + mm.centerX) * s, (y + mm.centerY) * s];
  }
  function m2w(mx, my) {
    const mm = S.mini;
    const s = mm.scale || 1 / (1 << (mm.mag || 4));
    return [mx / s - mm.centerX, my / s - mm.centerY];
  }
  function walkFh(cb) {
    const fh = S.mapData && S.mapData.sections && S.mapData.sections.foothold;
    if (!fh) return;
    for (const page of fh.children || [])
      for (const grp of page.children || [])
        for (const n of grp.children || []) {
          const f = fields(n);
          if (f.x1 !== undefined) cb(f);
        }
  }
  function miniHit(f) {
    return [
      [w2m(f.x1, f.y1)[0], w2m(f.x1, f.y1)[1]],
      [w2m(f.x2, f.y2)[0], w2m(f.x2, f.y2)[1]],
    ];
  }

  // 程序重绘: 按 v83 客户端小地图的规则, 从当前地图几何现算一张 1/2^mag 位图
  function buildRegen() {
    const mm = S.mini, c = mm.canvas;
    const cv = document.createElement("canvas");
    cv.width = c.w; cv.height = c.h;
    const g = cv.getContext("2d");
    g.fillStyle = "#141925"; g.fillRect(0, 0, c.w, c.h);
    // 若有原图, 以低透明度作底图氛围 (模拟缩小后的地图背景)
    if (S.miniImg) { g.save(); g.globalAlpha = 0.28; g.drawImage(S.miniImg, 0, 0); g.restore(); }
    g.lineWidth = 1; g.lineCap = "round";

    // 立足点 → 亮黄 #FFFF99
    g.strokeStyle = "#ffff99";
    walkFh(f => {
      const [a, b] = miniHit(f);
      g.beginPath(); g.moveTo(Math.round(a[0]) + .5, Math.round(a[1]) + .5);
      g.lineTo(Math.round(b[0]) + .5, Math.round(b[1]) + .5); g.stroke();
    });
    // 绳梯 → 紫 #BB77DD
    const lr = S.mapData && S.mapData.sections && S.mapData.sections.ladderRope;
    if (lr) {
      g.strokeStyle = "#bb77dd";
      for (const n of lr.children || []) {
        const f = fields(n);
        if (f.x === undefined || f.y1 === undefined) continue;
        const [x, y1] = w2m(+f.x, +f.y1), [, y2] = w2m(+f.x, +f.y2);
        g.beginPath(); g.moveTo(Math.round(x) + .5, Math.round(y1) + .5);
        g.lineTo(Math.round(x) + .5, Math.round(y2) + .5); g.stroke();
      }
    }
    // 传送门 → 红点 (出生点稍大)
    const ps = S.mapData && S.mapData.sections && S.mapData.sections.portal;
    if (ps) {
      for (const n of ps.children || []) {
        const f = fields(n);
        if (f.x === undefined || f.y === undefined) continue;
        const [x, y] = w2m(+f.x, +f.y);
        g.fillStyle = String(f.pt) === "0" ? "#ff4444" : "#ff9955";
        g.beginPath(); g.arc(Math.round(x) + .5, Math.round(y) + .5,
                             String(f.pt) === "0" ? 2 : 1.4, 0, Math.PI * 2); g.fill();
      }
    }
    S.regen = cv;
  }

  function miniZoomValue() {
    const c = S.mini.canvas;
    const st = $("miniStage");
    const fitW = (st.clientWidth - 40) / c.w;
    const fitH = (st.clientHeight - 40) / c.h;
    S.miniFit = Math.max(1, Math.min(8, Math.floor(Math.min(fitW, fitH))));
    return S.miniZoom || S.miniFit;
  }

  function drawMini() {
    const mm = S.mini; if (!mm) return;
    const cv = $("miniCanvas"), c = mm.canvas, z = miniZoomValue();
    const W = c.w * z, H = c.h * z;
    const st = $("miniStage");
    cv.style.left = Math.max(0, Math.round((st.clientWidth - W) / 2)) + "px";
    cv.style.top = Math.max(0, Math.round((st.clientHeight - H) / 2)) + "px";
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    cv.style.width = W + "px"; cv.style.height = H + "px";
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.imageSmoothingEnabled = false;
    g.clearRect(0, 0, W, H);

    // 底图
    const base = S.miniMode === "regen" ? S.regen : S.miniImg;
    if (base) g.drawImage(base, 0, 0, W, H);
    else { g.fillStyle = "#1a1d24"; g.fillRect(0, 0, W, H); }

    const L = S.miniLayers;
    const showFH = L.fh || S.miniMode === "regen";
    const showLR = L.lr || S.miniMode === "regen";
    const showPT = L.portal || S.miniMode === "regen";

    if (L.grid) {
      // 每 16 小地图像素 = 16 * 2^mag 世界像素 (mag=4 → 256px)
      const step = 16 * z;
      g.strokeStyle = "rgba(255,255,255,.14)"; g.lineWidth = 1;
      for (let x = 0; x < W; x += step) { g.beginPath(); g.moveTo(x + .5, 0); g.lineTo(x + .5, H); g.stroke(); }
      for (let y = 0; y < H; y += step) { g.beginPath(); g.moveTo(0, y + .5); g.lineTo(W, y + .5); g.stroke(); }
    }
    if (showFH) {
      g.strokeStyle = "#ffff99"; g.lineWidth = Math.max(1, z * .8);
      walkFh(f => {
        const [a, b] = miniHit(f);
        g.beginPath(); g.moveTo(a[0] * z, a[1] * z); g.lineTo(b[0] * z, b[1] * z); g.stroke();
      });
    }
    if (showLR) {
      const lr = S.mapData && S.mapData.sections && S.mapData.sections.ladderRope;
      if (lr) {
        g.strokeStyle = "#bb77dd"; g.lineWidth = Math.max(1, z * .8);
        for (const n of lr.children || []) {
          const f = fields(n);
          if (f.x === undefined || f.y1 === undefined) continue;
          const [x, y1] = w2m(+f.x, +f.y1), [, y2] = w2m(+f.x, +f.y2);
          g.beginPath(); g.moveTo(x * z, y1 * z); g.lineTo(x * z, y2 * z); g.stroke();
        }
      }
    }
    if (showPT) {
      const ps = S.mapData && S.mapData.sections && S.mapData.sections.portal;
      if (ps) for (const n of ps.children || []) {
        const f = fields(n);
        if (f.x === undefined || f.y === undefined) continue;
        const [x, y] = w2m(+f.x, +f.y);
        g.fillStyle = String(f.pt) === "0" ? "#ff4444" : "#ff9955";
        g.beginPath(); g.arc(x * z, y * z, (String(f.pt) === "0" ? 2.2 : 1.5) * z, 0, Math.PI * 2); g.fill();
      }
    }
    if (L.vr) {
      const vr = mm.vr || {};
      const [x1, y1] = w2m(vr.left || 0, vr.top || 0);
      const [x2, y2] = w2m(vr.right || c.w, vr.bottom || c.h);
      g.strokeStyle = "#5ad2ff"; g.lineWidth = 1; g.setLineDash([4, 3]);
      g.strokeRect(x1 * z, y1 * z, (x2 - x1) * z, (y2 - y1) * z); g.setLineDash([]);
    }

    // mapMark 徽章 (MapHelper.img/mark/<info.mapMark>)
    const markUrl = mm.markers && mm.mapMark && mm.markers.mark[mm.mapMark];
    if (markUrl) {
      const im = S.readyImgs.get(markUrl);
      if (im) g.drawImage(im, 4 * z, 4 * z, 38 * z, 38 * z);
      else getImg(markUrl).then(r => { if (r && S.mini === mm) drawMini(); });
    }
    // 玩家点 (绿色)
    const [px, py] = w2m(S.player.x, S.player.y);
    g.fillStyle = "#37e06a"; g.strokeStyle = "#0b2413"; g.lineWidth = 1;
    g.beginPath(); g.arc(px * z, py * z, Math.max(3, 2 * z), 0, Math.PI * 2); g.fill(); g.stroke();

    // HUD
    const h = S.hover;
    $("miniHud").innerHTML =
      `地图 ${S.mapId} · 画布 ${c.w}×${c.h} · 1:${1 / (mm.scale || 1 / 16)}<br>` +
      (h ? `鼠标 世界(${Math.round(h[0])}, ${Math.round(h[1])}) · 像素(${Math.round(h[2])}, ${Math.round(h[3])})<br>` : "") +
      `玩家 世界(${Math.round(S.player.x)}, ${Math.round(S.player.y)}) · mapMark=${mm.mapMark || "-"}`;
  }

  async function loadMini(mapId) {
    S.mapId = mapId; $("mapInput").value = mapId;
    const [mm, md] = await Promise.all([
      getJSON("/api/minimap?map=" + encodeURIComponent(mapId)),
      getJSON("/api/map?map=" + encodeURIComponent(mapId)),
    ]);
    S.mini = mm; S.mapData = md;
    if (!mm.canvas) { toast("该地图没有 miniMap/canvas 节点"); return; }
    S.miniImg = await loadImage(mm.canvas.url);
    // 默认落在画布中心对应的世界坐标 (画布左上角世界 = (-centerX, -centerY)); 有出生传送门时下方覆盖
    const mmSpan = mm.mag !== undefined ? (1 << mm.mag) : 16;
    S.player = { x: -(mm.centerX || 0) + (mm.canvas.w * mmSpan) / 2,
                 y: -(mm.centerY || 0) + (mm.canvas.h * mmSpan) / 2 };
    // 优先把玩家定位到第一个出生传送门
    const ps = md.sections && md.sections.portal;
    if (ps) for (const n of ps.children || []) {
      const f = fields(n);
      if (String(f.pt) === "0" && f.x !== undefined) { S.player = { x: +f.x, y: +f.y }; break; }
    }
    buildRegen();
    $("miniInfo").innerHTML = [
      `width / height : ${mm.width} × ${mm.height}`,
      `centerX / centerY : ${mm.centerX} / ${mm.centerY}`,
      `mag : ${mm.mag} → scale = ${mm.scale}`,
      `canvas : ${mm.canvas.w} × ${mm.canvas.h}`,
      `mapMark : ${mm.mapMark || "-"} · hideMinimap : ${mm.hideMinimap}`,
      `VR : [${mm.vr.left}, ${mm.vr.top}, ${mm.vr.right}, ${mm.vr.bottom}]`,
      `立足点 / 绳梯 / 传送门 : 见 sections 节点`,
    ].join("<br>");
    $("px").value = Math.round(S.player.x); $("py").value = Math.round(S.player.y);
    drawMini();
    // 大地图定位信息也随当前地图刷新
    if (S.region) locateMap(false);
  }

  // ------------------------------------------------------------------ 大地图

  function fillRegionSelect(regions) {
    const sel = $("regionSel");
    const cur = sel.value;
    if (sel.options.length === regions.length && regions.every((r, i) => sel.options[i].value === r)) return;
    sel.innerHTML = "";
    for (const r of regions) sel.add(new Option(r, r));
    if (cur) sel.value = cur;
  }

  async function loadWorld(region, centerSpot) {
    const url = region ? "/api/worldmap?region=" + encodeURIComponent(region)
                       : "/api/worldmap?map=" + encodeURIComponent(S.mapId);
    const d = await getJSON(url);
    S.world = d; S.region = d.region; S.found = d.found;
    fillRegionSelect(d.regions);
    $("regionSel").value = d.region.name;
    $("parentMap").textContent = d.region.parentMap || "(根)";
    // 预载所有 canvas
    const urls = [d.region.base && d.region.base.url];
    for (const s of d.region.spots) if (s.path) urls.push(s.path.url);
    for (const l of d.region.links) if (l.img) urls.push(l.img.url);
    await Promise.all(urls.filter(Boolean).map(loadImage));
    renderSpotList();
    if (centerSpot) centerOnSpot(centerSpot);
    drawWorld();
  }
  function locateMap(center = true) {
    const url = "/api/worldmap?map=" + encodeURIComponent(S.mapId);
    return getJSON(url).then(d => {
      S.found = d.found;
      fillRegionSelect(d.regions);
      if (d.region && d.region.name !== (S.region && S.region.name)) {
        S.world = d; S.region = d.region;
        $("regionSel").value = d.region.name;
        $("parentMap").textContent = d.region.parentMap || "(根)";
        const urls = [d.region.base && d.region.base.url];
        for (const s of d.region.spots) if (s.path) urls.push(s.path.url);
        for (const l of d.region.links) if (l.img) urls.push(l.img.url);
        return Promise.all(urls.filter(Boolean).map(loadImage)).then(() => {
          S.selectedSpot = d.found ? d.found.spot : -1;
          renderSpotList();
          if (center && d.found) centerOnSpot(d.found.spot);
          drawWorld();
        });
      }
      S.selectedSpot = d.found ? d.found.spot : -1;
      renderSpotList();
      if (center && d.found) centerOnSpot(d.found.spot);
      drawWorld();
    });
  }
  function centerOnSpot(spotId) {
    const s = S.region && S.region.spots.find(x => x.id === spotId);
    if (!s) return;
    S.worldPan = { x: -s.spot[0] * S.worldZoom, y: -s.spot[1] * S.worldZoom };
  }
  function wScreen(u, v) {
    const st = $("worldStage");
    return [st.clientWidth / 2 + S.worldPan.x + u * S.worldZoom,
            st.clientHeight / 2 + S.worldPan.y + v * S.worldZoom];
  }
  function s2w(sx, sy) {
    const st = $("worldStage");
    return [(sx - st.clientWidth / 2 - S.worldPan.x) / S.worldZoom,
            (sy - st.clientHeight / 2 - S.worldPan.y) / S.worldZoom];
  }

  // 底图未包含常态美术的跳转贴图 (如补丁新增的「东方神州」): linkImg 内带有底图没有的
  // 深色横幅/文字, 需常驻显示常态版; 悬停时再叠加完整高亮 linkImg。
  function prepareLinkOverlays() {
    const R = S.region;
    if (!R || !R.base || !R.base.origin || !R.base.url) return;
    const bIm = S.readyImgs.get(R.base.url);
    if (!bIm) return;
    for (const l of R.links) {
      if (l.baseOverlay !== undefined) continue;
      l.baseOverlay = false;
      if (!l.img || !l.img.origin || !l.img.url || !l.img.w || !l.img.h) continue;
      const lIm = S.readyImgs.get(l.img.url);
      if (!lIm) continue;
      const w = l.img.w, h = l.img.h;
      try {
        const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
        const g = cv.getContext("2d", { willReadFrequently: true });
        g.drawImage(bIm, R.base.origin[0] - l.img.origin[0], R.base.origin[1] - l.img.origin[1]);
        const bd = g.getImageData(0, 0, w, h).data;
        g.clearRect(0, 0, w, h);
        g.drawImage(lIm, 0, 0, w, h);
        const ld = g.getImageData(0, 0, w, h).data;
        let darkOverBright = 0, opaque = 0;
        for (let i = 0; i < bd.length; i += 4) {
          if (ld[i + 3] < 128 || bd[i + 3] < 128) continue;
          opaque++;
          if ((ld[i] + ld[i + 1] + ld[i + 2]) / 3 < 90 &&
              (bd[i] + bd[i + 1] + bd[i + 2]) / 3 > 130) darkOverBright++;
        }
        // 常态横幅被高亮贴图覆盖时, 深色文字/描边成片落在底图明亮背景上
        if (opaque && darkOverBright >= 200 && darkOverBright / opaque >= .07) l.baseOverlay = true;
      } catch (_) { /* 读取像素失败时沿用默认悬停高亮行为 */ }
    }
  }
  function normalOverlay(url) {
    if (S.normalImgs.has(url)) return S.normalImgs.get(url);
    const im = S.readyImgs.get(url);
    if (!im) return null;
    const cv = document.createElement("canvas");
    cv.width = im.naturalWidth; cv.height = im.naturalHeight;
    const g = cv.getContext("2d", { willReadFrequently: true });
    g.drawImage(im, 0, 0);
    try {
      const d = g.getImageData(0, 0, cv.width, cv.height), p = d.data;
      for (let i = 0; i < p.length; i += 4) {
        if (p[i + 3] < 8) continue;
        p[i] = Math.round(p[i] * .85);
        p[i + 1] = Math.round(p[i + 1] * .85);
        p[i + 2] = Math.round(p[i + 2] * .85);
      }
      g.putImageData(d, 0, 0);
    } catch (_) { return im; }
    S.normalImgs.set(url, cv);
    return cv;
  }

  function drawWorld() {
    const R = S.region; if (!R) return;
    prepareLinkOverlays();
    const cv = $("worldCanvas"), st = $("worldStage"), z = S.worldZoom;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(st.clientWidth * dpr); cv.height = Math.round(st.clientHeight * dpr);
    cv.style.width = st.clientWidth + "px"; cv.style.height = st.clientHeight + "px";
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, st.clientWidth, st.clientHeight);
    const img = rec => rec && S.readyImgs.get(rec.url);
    const drawCanvas = (rec, dx, dy, sx = 1, sy = 1) => {
      const im = img(rec);
      if (im) g.drawImage(im, dx, dy, rec.w * sx * z, rec.h * sy * z);
    };

    // 1. 底图: origin 是底图中心锚点
    const base = R.base;
    const [bx, by] = base ? wScreen(-base.origin[0], -base.origin[1]) : [0, 0];
    if (base) drawCanvas(base, bx, by);
    else if (R.custom) {
      g.fillStyle = "rgba(255,255,255,.04)";
      g.fillRect(0, 0, st.clientWidth, st.clientHeight);
      g.fillStyle = "rgba(200,210,225,.85)"; g.font = "14px system-ui"; g.textAlign = "center";
      g.fillText("自定义区域暂无底图 — 在「大地图编辑」面板上传后开始布置点位", st.clientWidth / 2, st.clientHeight / 2);
      g.textAlign = "start";
    }

    // 2. MapList 附带 canvas (路线段/标签牌): 与底图同一锚定 — canvas origin 对齐底图 origin 点。
    //    游戏中只对当前位置/悬停的点位显示路线, 这里对选中或命中的点位绘制。
    for (const s of R.spots) if (s.path && s.path.origin) {
      const isCur = S.found && S.found.region === R.name && S.found.spot === s.id;
      if (!isCur && S.selectedSpot !== s.id) continue;
      const [px, py] = wScreen(-s.path.origin[0], -s.path.origin[1]);
      drawCanvas(s.path, px, py);
    }
    // 3. MapLink 跨区域跳转图标: origin 锚点对齐底图 origin 点。
    //    linkImg 是高亮版贴图: 常态显示底图横幅, 悬停叠加高亮图 (变色);
    //    底图缺失常态美术的跳转 (baseOverlay) 则常驻显示常态版, 悬停显示高亮 linkImg。
    //    自定义区域无 linkImg, 用 pos 画可点击标记。
    for (const l of R.links) {
      let px, py, w = 0, h = 0;
      const hot = S.worldHoverLink === l.id || S.worldSelLink === l.id;
      if (l.hoverOnly && !hot) continue;  // hoverOnly: 默认不画, 鼠标悬停才显示 (对齐客户端行为)
      if (l.img && l.img.origin) {
        const [sx, sy] = imgScaleOf(l);
        px = wScreen(-l.img.origin[0], -l.img.origin[1])[0];
        py = wScreen(-l.img.origin[0], -l.img.origin[1])[1];
        w = l.img.w * sx * z; h = l.img.h * sy * z;
        if (hot) drawCanvas(l.img, px, py, sx, sy);
        else if (l.baseOverlay) {
          const norm = normalOverlay(l.img.url);
          if (norm) g.drawImage(norm, px, py, w, h);
          else drawCanvas(l.img, px, py, sx, sy);
        }
      } else if (l.pos) {
        [px, py] = wScreen(l.pos[0], l.pos[1]);
        w = h = 26 * z;
        g.beginPath(); g.arc(px + w / 2, py + h / 2, 11 * z, 0, Math.PI * 2);
        g.fillStyle = hot ? "rgba(255,205,80,.85)" : "rgba(70,150,255,.55)";
        g.fill(); g.strokeStyle = "#101319"; g.lineWidth = 1.5; g.stroke();
        g.fillStyle = "#101319"; g.font = "bold " + Math.round(12 * z) + "px system-ui";
        g.textAlign = "center"; g.textBaseline = "middle";
        g.fillText("↗", px + w / 2, py + h / 2);
        g.textAlign = "start"; g.textBaseline = "alphabetic";
        if (l.toolTip) {
          g.fillStyle = "rgba(20,24,32,.75)";
          g.fillRect(px + w / 2 - 30 * z, py + h + 2, 60 * z, 14 * z);
          g.fillStyle = "#fff"; g.font = Math.round(9 * z) + "px system-ui";
          g.fillText(l.toolTip, px + w / 2 - 28 * z, py + h + 12 * z);
        }
      } else continue;
      g.strokeStyle = hot ? "rgba(255,225,120,.95)" : "rgba(255,215,110,.3)";
      g.lineWidth = hot ? 2 : 1;
      g.strokeRect(px, py, w, h);
    }
    // 4. MapList 点位
    for (const s of R.spots) {
      const [px, py] = wScreen(s.spot[0], s.spot[1]);
      const isCur = S.found && S.found.region === R.name && S.found.spot === s.id;
      const isSel = S.selectedSpot === s.id;
      const inCurrent = s.maps.includes(Number(S.mapId));
      const col = isCur ? "#37e06a" : (s.type === 0 ? "#ffd76e" : "#5ad2ff");
      g.beginPath(); g.arc(px, py, (isCur || isSel ? 7 : 4) * Math.sqrt(z), 0, Math.PI * 2);
      g.fillStyle = col; g.fill(); g.strokeStyle = "#101319"; g.lineWidth = 1.5; g.stroke();
      if (isCur || isSel) {
        g.strokeStyle = "#fff"; g.lineWidth = 1.5;
        g.beginPath(); g.arc(px, py, 10 * Math.sqrt(z), 0, Math.PI * 2); g.stroke();
      } else if (inCurrent) {
        g.strokeStyle = "#37e06a"; g.lineWidth = 1;
        g.beginPath(); g.arc(px, py, 6.5 * Math.sqrt(z), 0, Math.PI * 2); g.stroke();
      }
    }
    // 5. 编辑模式选中标记: 带贴图跳转 = 选框 + 8 个缩放手柄; 其余 = 虚线圆
    if (S.wedit.on && S.wedit.sel) {
      const obj = wEditSelObj();
      if (obj) {
        if (S.wedit.sel.kind === "link" && obj.img && obj.img.origin) {
          const r0 = linkImgRect(obj);
          const [px, py] = wScreen(r0.x, r0.y);
          const w0 = r0.w * z, h0 = r0.h * z;
          g.strokeStyle = "#ffd76e"; g.lineWidth = 1.5;
          g.strokeRect(px, py, w0, h0);
          g.fillStyle = "#fff";
          for (const [, fx, fy] of WM_HANDLES) {
            g.fillRect(px + w0 * fx - 4, py + h0 * fy - 4, 8, 8);
            g.strokeRect(px + w0 * fx - 3.5, py + h0 * fy - 3.5, 7, 7);
          }
        } else {
          let cx, cy;
          if (S.wedit.sel.kind === "spot") [cx, cy] = wScreen(obj.spot[0], obj.spot[1]);
          else if (obj.pos) [cx, cy] = wScreen(obj.pos[0] + 13, obj.pos[1] + 13);
          if (cx !== undefined) {
            g.setLineDash([4, 3]);
            g.strokeStyle = "#ffd76e"; g.lineWidth = 1.5;
            g.beginPath(); g.arc(cx, cy, 14 * Math.sqrt(z), 0, Math.PI * 2); g.stroke();
            g.setLineDash([]);
          }
        }
      }
    }
    // 6. 悬停跳转提示: 显示 toolTip 与 linkMap 目标区域
    if (S.worldHoverLink !== -1) {
      const l = R.links.find(x => x.id === S.worldHoverLink);
      if (l) {
        let tx, ty, lh = 0;
        if (l.img && l.img.origin) { [tx, ty] = wScreen(-l.img.origin[0], -l.img.origin[1]); lh = l.img.h * imgScaleOf(l)[1] * z; }
        else if (l.pos) { [tx, ty] = wScreen(l.pos[0], l.pos[1]); lh = 26 * z; }
        if (tx !== undefined) {
          const text = (l.toolTip ? l.toolTip + "  " : "") + "↗ " + (l.linkMap || "");
          g.font = "12px system-ui";
          const tw = Math.ceil(g.measureText(text).width) + 14, bh = 22;
          let bx = tx, by = ty - bh - 4;
          if (by < 4) by = ty + lh + 4;
          bx = Math.max(4, Math.min(bx, st.clientWidth - tw - 4));
          by = Math.max(4, Math.min(by, st.clientHeight - bh - 4));
          g.fillStyle = "rgba(16,19,25,.9)"; g.fillRect(bx, by, tw, bh);
          g.strokeStyle = "rgba(255,215,110,.85)"; g.lineWidth = 1;
          g.strokeRect(bx + .5, by + .5, tw - 1, bh - 1);
          g.fillStyle = "#ffe08a"; g.textBaseline = "middle";
          g.fillText(text, bx + 7, by + bh / 2);
          g.textBaseline = "alphabetic";
        }
      }
    }
    $("worldHud").innerHTML = `区域 <b>${R.name}</b> (${R.spots.length} 点位 / ${R.links.length} 跳转) · 缩放 ${Math.round(z * 100)}% · 双击跳转图标进入 / 右键返回上一层` +
      (S.found && S.found.region === R.name ? ` · 当前地图在点位 #${S.found.spot}` : " · 当前地图不在本区域");
  }

  function renderSpotList() {
    const R = S.region; if (!R) return;
    const box = $("spotList"); box.innerHTML = "";
    for (const l of R.links) {
      const el = document.createElement("div"); el.className = "item";
      el.innerHTML = `<span>↗</span><span>${l.linkMap}</span><span class="hint">${l.toolTip || ""}</span>`;
      el.onclick = () => loadWorld(l.linkMap);
      box.appendChild(el);
    }
    for (const s of R.spots) {
      const el = document.createElement("div");
      el.className = "item" + (s.id === S.selectedSpot ? " on" : "");
      const head = s.maps.length ? s.maps[0] : "-";
      const title = s.title ? " · " + s.title : "";
      el.innerHTML = `<span class="id">#${s.id}</span><span>${head}${s.maps.length > 1 ? " 等 " + s.maps.length + " 张" : ""}</span><span class="hint">${title}</span>`;
      el.onclick = () => {
        S.selectedSpot = s.id; renderSpotList(); drawWorld(); showSpot(s);
      };
      box.appendChild(el);
    }
    if (S.found && S.found.region === R.name) showSpot(R.spots.find(x => x.id === S.found.spot));
  }
  function showSpot(s) {
    if (!s) return;
    const box = $("spotInfo");
    box.innerHTML = `<div class="kv">点位 #${s.id} · spot(${s.spot.join(", ")}) · type=${s.type}${s.title ? " · " + s.title : ""}</div>`;
    const list = document.createElement("div"); list.className = "list";
    for (const mid of s.maps) {
      const it = document.createElement("div"); it.className = "item";
      it.innerHTML = `<span class="id">${mid}</span><button class="gray" style="margin-left:auto">载入</button>`;
      it.onclick = e => {
        if (e.target.tagName !== "BUTTON") return;
        window.open("/?map=" + mid, "_blank");
      };
      list.appendChild(it);
    }
    box.appendChild(list);
  }

  // ------------------------------------------------------------------ 交互绑定

  function bindMiniPointer() {
    const cv = $("miniCanvas");
    const pos = e => {
      const r = cv.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    const setPlayer = (sx, sy) => {
      const z = miniZoomValue();
      const [wx, wy] = m2w(sx / z, sy / z);
      S.player = { x: Math.round(wx), y: Math.round(wy) };
      $("px").value = S.player.x; $("py").value = S.player.y;
      drawMini();
    };
    cv.addEventListener("pointerdown", e => {
      if (!S.mini) return;
      cv.setPointerCapture(e.pointerId); S.miniDrag = true;
      const [x, y] = pos(e); setPlayer(x, y);
    });
    cv.addEventListener("pointermove", e => {
      if (!S.mini) return;
      const [x, y] = pos(e), z = miniZoomValue();
      S.hover = m2w(x / z, y / z).concat([x / z, y / z]);
      if (S.miniDrag) setPlayer(x, y); else drawMini();
    });
    cv.addEventListener("pointerup", () => S.miniDrag = false);
    cv.addEventListener("pointerleave", () => { S.hover = null; if (S.mini) drawMini(); });
  }
  function linkRect(l) {
    // 命中矩形 (世界坐标): hit 优先, 其次 img/origin (含缩放), 最后 pos 标记
    if (l.hit) return { x: l.hit[0], y: l.hit[1], w: l.hit[2], h: l.hit[3] };
    if (l.img && l.img.origin) {
      const [sx, sy] = imgScaleOf(l);
      return { x: -l.img.origin[0], y: -l.img.origin[1], w: l.img.w * sx, h: l.img.h * sy };
    }
    if (l.pos) return { x: l.pos[0], y: l.pos[1], w: 26, h: 26 };
    return null;
  }
  function imgScaleOf(l) {
    // img 缩放系数 (sx/sy 缺省 1), 供渲染/命中/拉伸共用
    return [Number(l.img.sx) > 0 ? +l.img.sx : 1, Number(l.img.sy) > 0 ? +l.img.sy : 1];
  }
  function linkImgRect(l) {
    // img 贴图的世界矩形 (含缩放; 不考虑 hit 自定义命中区, 缩放手柄/选框专用)
    const [sx, sy] = imgScaleOf(l);
    return { x: -l.img.origin[0], y: -l.img.origin[1], w: l.img.w * sx, h: l.img.h * sy };
  }
  function linkAt(u, v) {
    // 重叠时小命中区优先 (如冒险岛木牌入口叠在大区域跳转之上)
    const idx = S.region.links.map((l, i) => i).sort((a, b) => {
      const ra = linkRect(S.region.links[a]) || { w: 1e9, h: 1e9 };
      const rb = linkRect(S.region.links[b]) || { w: 1e9, h: 1e9 };
      return ra.w * ra.h - rb.w * rb.h;
    });
    for (const i of idx) {
      const r = linkRect(S.region.links[i]);
      if (!r) continue;
      if (u >= r.x && u <= r.x + r.w && v >= r.y && v <= r.y + r.h) return S.region.links[i];
    }
    return null;
  }

  function spotAt(u, v) {
    let best = null, bd = 12 / S.worldZoom;
    for (const s of S.region.spots) {
      const d2 = Math.hypot(u - s.spot[0], v - s.spot[1]);
      if (d2 < bd) { bd = d2; best = s; }
    }
    return best;
  }
  function wEditSelObj() {
    const w = S.wedit; if (!w.sel) return null;
    if (w.sel.kind === "spot") return S.region.spots.find(x => x.id === w.sel.id) || null;
    return S.region.links.find(x => x.id === w.sel.id) || null;
  }
  // 编辑模式缩放手柄: 4 边 + 4 角, 屏幕坐标命中半径 7px (左右上下自由拉伸)
  const WM_HANDLES = [["nw", 0, 0], ["n", .5, 0], ["ne", 1, 0], ["e", 1, .5], ["se", 1, 1], ["s", .5, 1], ["sw", 0, 1], ["w", 0, .5]];
  const WM_HANDLE_CURSORS = { n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize", ne: "nesw-resize", sw: "nesw-resize", nw: "nwse-resize", se: "nwse-resize" };
  function selLinkHandleAt(mx, my) {
    if (!S.wedit.on || !S.region || !S.wedit.sel || S.wedit.sel.kind !== "link") return null;
    const obj = wEditSelObj();
    if (!obj || !obj.img || !obj.img.origin) return null;
    const r = linkImgRect(obj);
    const [px, py] = wScreen(r.x, r.y);
    const w = r.w * S.worldZoom, h = r.h * S.worldZoom;
    for (const [name, fx, fy] of WM_HANDLES) {
      if (Math.abs(mx - (px + w * fx)) <= 7 && Math.abs(my - (py + h * fy)) <= 7) return name;
    }
    return null;
  }

  function bindWorldPointer() {
    const cv = $("worldCanvas");
    cv.addEventListener("pointerdown", e => {
      if (!S.region || e.button === 2) return;
      cv.setPointerCapture(e.pointerId);
      const r = cv.getBoundingClientRect();
      const [u, v] = s2w(e.clientX - r.left, e.clientY - r.top);
      if (S.wedit.on && e.button === 0) {
        // 编辑模式: 选中带贴图跳转的缩放手柄优先 → 开始拉伸
        const mxs = e.clientX - r.left, mys = e.clientY - r.top;
        const hnd = selLinkHandleAt(mxs, mys);
        if (hnd) {
          const obj = wEditSelObj();
          if (obj && obj.img && obj.img.origin) {
            S.wedit.drag = { kind: "resize", obj, handle: hnd, rect: linkImgRect(obj), moved: false };
            return;
          }
        }
        // 带贴图的跳转 (img.origin 锚点) 与 pos 标记跳转都可拖动
        const hitLink = linkAt(u, v);
        if (hitLink && (hitLink.pos || (hitLink.img && hitLink.img.origin))) {
          const anchor = hitLink.pos || [-hitLink.img.origin[0], -hitLink.img.origin[1]];
          S.wedit.drag = { kind: "link", obj: hitLink, dx: anchor[0] - u, dy: anchor[1] - v, moved: false };
          return;
        }
        const hitSpot = spotAt(u, v);
        if (hitSpot) {
          S.wedit.drag = { kind: "spot", obj: hitSpot, dx: hitSpot.spot[0] - u, dy: hitSpot.spot[1] - v, moved: false };
          return;
        }
      }
      S.worldDrag = { x: e.clientX, y: e.clientY, pan: { ...S.worldPan }, moved: false };
    });
    cv.addEventListener("pointermove", e => {
      if (S.wedit.drag) {
        const d = S.wedit.drag;
        const r = cv.getBoundingClientRect(), [u, v] = s2w(e.clientX - r.left, e.clientY - r.top);
        if (d.kind === "spot") d.obj.spot = [Math.round(u + d.dx), Math.round(v + d.dy)];
        else if (d.kind === "resize") {
          // 拉伸: 对应边跟随指针, 对侧固定; 同步 origin 锚点与 pos
          const R0 = d.rect, im = d.obj.img;
          let x0 = R0.x, y0 = R0.y, x1 = R0.x + R0.w, y1 = R0.y + R0.h;
          if (d.handle.includes("w")) x0 = u;
          if (d.handle.includes("e")) x1 = u;
          if (d.handle.includes("n")) y0 = v;
          if (d.handle.includes("s")) y1 = v;
          if (x1 - x0 < 4) x1 = x0 + 4;
          if (y1 - y0 < 4) y1 = y0 + 4;
          im.sx = Math.max(0.05, Math.round((x1 - x0) / im.w * 1000) / 1000);
          im.sy = Math.max(0.05, Math.round((y1 - y0) / im.h * 1000) / 1000);
          im.origin = [Math.round(-x0), Math.round(-y0)];
          d.obj.pos = [-im.origin[0], -im.origin[1]];
        }
        else {
          const p = [Math.round(u + d.dx), Math.round(v + d.dy)];
          d.obj.pos = p;
          // 带贴图的跳转: 同步 origin 锚点 (渲染位置由 img.origin 决定)
          if (d.obj.img && d.obj.img.origin) d.obj.img.origin = [-p[0], -p[1]];
        }
        d.moved = true;
        drawWorld(); renderWorldEditForm();
        return;
      }
      if (S.worldDrag) {
        const dx = e.clientX - S.worldDrag.x, dy = e.clientY - S.worldDrag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) S.worldDrag.moved = true;
        S.worldPan = { x: S.worldDrag.pan.x + dx, y: S.worldDrag.pan.y + dy };
        drawWorld();
        return;
      }
      if (!S.region) return;
      // 悬停跳转图标高亮 (与游戏"变色"行为一致); 编辑模式手柄悬停 → 拉伸光标
      const r = cv.getBoundingClientRect(), mxs = e.clientX - r.left, mys = e.clientY - r.top;
      if (S.wedit.on) {
        const hnd = selLinkHandleAt(mxs, mys);
        cv.style.cursor = hnd ? WM_HANDLE_CURSORS[hnd] : "";
        if (hnd) return;
      }
      const [u, v] = s2w(mxs, mys);
      const hit = linkAt(u, v);
      const hid = hit ? hit.id : -1;
      if (S.worldHoverLink !== hid) {
        S.worldHoverLink = hid;
        cv.style.cursor = hit ? "pointer" : "";
        drawWorld();
      }
    });
    cv.addEventListener("pointerup", e => {
      const d = S.wedit.drag;
      if (d && d.moved) {
        // 真实拖动结束: 拖动者自动成为选中项
        S.wedit.drag = null;
        if (S.wedit.on) {
          S.wedit.sel = { kind: d.kind === "spot" ? "spot" : "link", id: d.obj.id };
          if (d.kind !== "spot") S.worldSelLink = d.obj.id; else S.selectedSpot = d.obj.id;
        }
        renderWorldEditForm(); renderSpotList(); drawWorld();
        return;
      }
      S.wedit.drag = null;  // 原地点击 (未移动) → 继续走下方选中/落位逻辑, 不吞掉点选
      const wd = S.worldDrag; S.worldDrag = null;
      if (!S.region) return;
      if (wd && wd.moved) return;  // 画布平移结束
      if (!wd && !d) return;       // 与画布无关的松手
      const r = cv.getBoundingClientRect(), [u, v] = s2w(e.clientX - r.left, e.clientY - r.top);
      // 编辑模式: 待放置元素 → 空白处点击落位
      if (S.wedit.on && S.wedit.pending) {
        addWorldElement(S.wedit.pending, u, v);
        return;
      }
      // 编辑模式: 点击空白 → 取消选中
      if (S.wedit.on && !linkAt(u, v) && !spotAt(u, v)) {
        S.wedit.sel = null; S.selectedSpot = -1;
        renderWorldEditForm(); renderSpotList(); drawWorld();
        return;
      }
      // 单击跳转图标: 仅选中高亮 (进入用双击); 点位: 选中并显示详情
      const hit = linkAt(u, v);
      if (S.wedit.on) {
        if (hit) { S.wedit.sel = { kind: "link", id: hit.id }; S.worldSelLink = hit.id; renderWorldEditForm(); drawWorld(); return; }
        const sp = spotAt(u, v);
        if (sp) { S.wedit.sel = { kind: "spot", id: sp.id }; S.selectedSpot = sp.id; renderWorldEditForm(); renderSpotList(); drawWorld(); showSpot(sp); return; }
        return;
      }
      const sel = hit ? hit.id : -1;
      if (S.worldSelLink !== sel) { S.worldSelLink = sel; drawWorld(); }
      let best = null, bd = 14 / S.worldZoom;
      for (const s of S.region.spots) {
        const d2 = Math.hypot(u - s.spot[0], v - s.spot[1]);
        if (d2 < bd) { bd = d2; best = s; }
      }
      if (best) { S.selectedSpot = best.id; renderSpotList(); drawWorld(); showSpot(best); }
    });
    // 双击: 进入点击的 link 地图
    cv.addEventListener("dblclick", e => {
      if (!S.region) return;
      const r = cv.getBoundingClientRect(), [u, v] = s2w(e.clientX - r.left, e.clientY - r.top);
      const hit = linkAt(u, v);
      if (hit) { loadWorld(hit.linkMap); return; }
      let best = null, bd = 14 / S.worldZoom;
      for (const s of S.region.spots) {
        const d2 = Math.hypot(u - s.spot[0], v - s.spot[1]);
        if (d2 < bd) { bd = d2; best = s; }
      }
      if (best && best.maps.length) window.open("/?map=" + best.maps[0], "_blank");
    });
    // 右键: 后退到上一层大地图
    cv.addEventListener("contextmenu", e => {
      e.preventDefault();
      if (!S.region) return;
      const parent = S.region.parentMap;
      if (parent && parent !== S.region.name) loadWorld(parent);
    });
    cv.addEventListener("pointerleave", () => {
      if (S.worldHoverLink != null && S.worldHoverLink !== -1) { S.worldHoverLink = -1; cv.style.cursor = ""; drawWorld(); }
    });
    cv.addEventListener("wheel", e => {
      if (!S.region) return;
      e.preventDefault();
      const r = cv.getBoundingClientRect();
      const before = s2w(e.clientX - r.left, e.clientY - r.top);
      S.worldZoom = Math.max(0.3, Math.min(3, S.worldZoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
      const after = s2w(e.clientX - r.left, e.clientY - r.top);
      S.worldPan.x += (after[0] - before[0]) * S.worldZoom;
      S.worldPan.y += (after[1] - before[1]) * S.worldZoom;
      drawWorld();
    }, { passive: false });
  }

  // ------------------------------------------------------------------ 大地图编辑模式

  function nextWorldId(list) {
    return list.reduce((m, x) => Math.max(m, +x.id || 0), -1) + 1;
  }
  function addWorldElement(kind, u, v) {
    const R = S.region;
    const p = [Math.round(u), Math.round(v)];
    if (kind === "spot") {
      const s = { id: nextWorldId(R.spots), spot: p, type: 0, title: "", maps: [] };
      R.spots.push(s);
      S.wedit.sel = { kind: "spot", id: s.id }; S.selectedSpot = s.id;
      renderSpotList(); showSpot(s);
    } else {
      const l = { id: nextWorldId(R.links), pos: p, linkMap: "WorldMap", toolTip: "" };
      R.links.push(l);
      S.wedit.sel = { kind: "link", id: l.id }; S.worldSelLink = l.id;
    }
    S.wedit.pending = null;
    syncWorldEditButtons(); renderWorldEditForm(); drawWorld();
    toast(kind === "spot" ? "已添加点位 — 在表单里填地图编号" : "已添加跳转 — linkMap 填目标区域名");
  }
  function recordWorldTomb(kind, id) {
    // merge 区域删除官方点位/跳转 → 记录墓碑 id (保存时回写 JSON)
    const key = "deleted" + kind + "Ids";
    const arr = S.region[key] || (S.region[key] = []);
    if (!arr.includes(id)) arr.push(id);
  }
  function deleteWorldSelection() {
    const w = S.wedit; if (!w.on || !w.sel || !S.region) return;
    if (w.sel.kind === "spot") {
      S.region.spots = S.region.spots.filter(x => x.id !== w.sel.id);
      S.selectedSpot = -1;
      if (S.region.merge) recordWorldTomb("Spot", w.sel.id);
    } else {
      S.region.links = S.region.links.filter(x => x.id !== w.sel.id);
      S.worldSelLink = -1;
      if (S.region.merge) recordWorldTomb("Link", w.sel.id);
    }
    w.sel = null;
    renderSpotList(); renderWorldEditForm(); drawWorld(); syncWorldEditButtons();
  }
  function _wmField(label, val, onchg, num) {
    const row = document.createElement("div"); row.className = "row";
    const lb = document.createElement("label"); lb.textContent = label;
    const inp = document.createElement("input");
    inp.type = num ? "number" : "text";
    inp.value = val; inp.style.flex = "1";
    inp.onchange = () => onchg(num ? +inp.value : inp.value);
    row.appendChild(lb); row.appendChild(inp);
    return row;
  }
  function renderWorldEditForm() {
    const box = $("worldEditForm");
    if (!S.wedit.on || !S.region || !S.wedit.sel) { box.innerHTML = '<div class="hint">未选中元素 (单击画布上的点位/跳转)</div>'; return; }
    const obj = wEditSelObj();
    if (!obj) { box.innerHTML = '<div class="hint">选中项不存在</div>'; return; }
    box.innerHTML = "";
    if (S.wedit.sel.kind === "spot") {
      box.appendChild(_wmField("编号", obj.id, v => { obj.id = v | 0; S.selectedSpot = obj.id; renderSpotList(); }, true));
      box.appendChild(_wmField("X", obj.spot[0], v => { obj.spot[0] = Math.round(v); drawWorld(); }, true));
      box.appendChild(_wmField("Y", obj.spot[1], v => { obj.spot[1] = Math.round(v); drawWorld(); }, true));
      const rowT = document.createElement("div"); rowT.className = "row";
      rowT.innerHTML = '<label>类型</label>';
      const sel = document.createElement("select"); sel.style.flex = "1";
      sel.add(new Option("0 · 普通 (蓝点)", "0")); sel.add(new Option("1 · 城镇 (黄点)", "1"));
      sel.value = String(obj.type || 0);
      sel.onchange = () => { obj.type = +sel.value; drawWorld(); };
      rowT.appendChild(sel); box.appendChild(rowT);
      box.appendChild(_wmField("标题", obj.title || "", v => { obj.title = v; renderSpotList(); }));
      box.appendChild(_wmField("地图号", (obj.maps || []).join(","), v => {
        obj.maps = v.split(/[,，\s]+/).map(x => x.trim()).filter(x => /^\d{5,9}$/.test(x)).map(Number);
        renderSpotList();
      }));
    } else {
      box.appendChild(_wmField("编号", obj.id, v => { obj.id = v | 0; }, true));
      box.appendChild(_wmField("X", obj.pos[0], v => { obj.pos[0] = Math.round(v); drawWorld(); }, true));
      box.appendChild(_wmField("Y", obj.pos[1], v => { obj.pos[1] = Math.round(v); drawWorld(); }, true));
      box.appendChild(_wmField("目标区域", obj.linkMap, v => { obj.linkMap = v.trim() || "WorldMap"; renderSpotList(); }));
      box.appendChild(_wmField("提示", obj.toolTip || "", v => { obj.toolTip = v; drawWorld(); }));
      if (obj.img) {
        const [scx, scy] = imgScaleOf(obj);
        box.appendChild(_wmField("缩放X", scx, v => { obj.img.sx = Math.max(0.05, Math.round((+v || 1) * 1000) / 1000); drawWorld(); }, true));
        box.appendChild(_wmField("缩放Y", scy, v => { obj.img.sy = Math.max(0.05, Math.round((+v || 1) * 1000) / 1000); drawWorld(); }, true));
      }
      const rowU = document.createElement("div"); rowU.className = "row";
      rowU.innerHTML = "<label>贴图</label>";
      const ub = document.createElement("button"); ub.className = "gray"; ub.style.flex = "1";
      ub.textContent = obj.img ? "替换跳转图 (linkImg)" : "上传跳转图 (linkImg)";
      ub.onclick = () => { const lf = $("worldLinkFile"); if (lf) lf.click(); };
      rowU.appendChild(ub);
      if (obj.img) {
        const rb = document.createElement("button"); rb.className = "chip"; rb.textContent = "×";
        rb.title = "移除跳转图 (回到圆点标记)";
        rb.onclick = () => { delete obj.img; delete obj.hit; delete obj.baseOverlay; drawWorld(); renderWorldEditForm(); };
        rowU.appendChild(rb);
      }
      box.appendChild(rowU);
      const rowH = document.createElement("div"); rowH.className = "row";
      rowH.innerHTML = "<label>显示</label>";
      const chk = document.createElement("input"); chk.type = "checkbox";
      chk.checked = obj.hoverOnly === true;
      chk.onchange = () => { if (chk.checked) obj.hoverOnly = true; else delete obj.hoverOnly; drawWorld(); };
      rowH.appendChild(chk);
      const hlab = document.createElement("span");
      hlab.textContent = "悬停才显示 (默认隐藏, 不烙进客户端底图)";
      hlab.style.cssText = "font-size:11px;opacity:.75;line-height:2";
      rowH.appendChild(hlab); box.appendChild(rowH);
    }
    const R = S.region;
    if (R.base && R.custom) {
      box.appendChild(_wmField("底图锚X", R.base.origin[0], v => { R.base.origin[0] = Math.round(v); drawWorld(); }, true));
      box.appendChild(_wmField("底图锚Y", R.base.origin[1], v => { R.base.origin[1] = Math.round(v); drawWorld(); }, true));
    }
  }
  function syncWorldEditButtons() {
    const w = S.wedit;
    $("btnWorldEdit").textContent = w.on ? "✅ 退出编辑" : "✏ 进入编辑";
    $("btnWorldEdit").className = w.on ? "green" : "gray";
    $("btnWorldSave").disabled = !w.on;
    $("btnWorldHistory").disabled = !w.on;
    $("btnAddSpot").classList.toggle("on", w.pending === "spot");
    $("btnAddLink").classList.toggle("on", w.pending === "link");
  }
  async function uploadWorldBase(file) {
    if (!file || !S.region) return;
    // 常态可用: 不强制进入编辑模式
    let R = S.region;
    if (!R.custom) {
      // 官方区域 → 选择: 原名覆盖 (遮蔽官方版) 或另存新自定义区域
      const over = confirm(
        "「" + R.name + "」目前是官方 WZ 区域。\n\n" +
        "【确定】= 直接覆盖本区域: 保存 worldmaps/" + R.name + ".json 遮蔽官方版,\n" +
        "        官方点位/跳转按 id 自动合并保留, 可用「🕘 历史」回滚\n\n" +
        "【取消】= 另存为新自定义区域 (官方原版不受影响)");
      if (over) {
        // 原地覆盖: 保留官方点位/跳转布局, 保存时按原名写回 (服务端与官方同名时自动 merge)
        R.merge = true;   // 删除官方点位/跳转会记录墓碑, 不会被官方数据复活
        R.custom = true;  // 转为自定义编辑态, 保存时跳过改名询问
      } else {
        const name = prompt("请输入新自定义区域名 (字母开头):", R.name + "_custom");
        if (!name || !/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name.trim())) return;
        const old = R;
        S.region = R = {
          name: name.trim(), parentMap: old.name, custom: true, base: null,
          spots: old.spots.map(s => ({ id: s.id, spot: [...s.spot], type: s.type, title: s.title || "", maps: [...(s.maps || [])] })),
          links: old.links.map(l => ({
            id: l.id, linkMap: l.linkMap, toolTip: l.toolTip || "",
            pos: l.img && l.img.origin ? [-l.img.origin[0], -l.img.origin[1]] : [0, 0],
          })),
        };
        renderSpotList();
      }
    }
    const dataURL = await new Promise((res, rej) => {
      const rd = new FileReader();
      rd.onload = () => res(rd.result); rd.onerror = () => rej(new Error("读取文件失败"));
      rd.readAsDataURL(file);
    });
    const r = await postJSON("/api/worldmap/upload", { name: R.name, data: dataURL.split(",")[1] });
    R.base = { url: r.url, w: r.w, h: r.h, origin: [Math.round(r.w / 2), Math.round(r.h / 2)] };
    evictImg(r.url);  // 同名覆盖上传: 绕过浏览器缓存取新图
    await loadImage(r.url);
    renderWorldEditForm(); drawWorld();
    toast("底图已上传 " + r.w + "×" + r.h + " — 记得保存区域");
  }
  async function uploadWorldLinkImg(file) {
    // 上传 Link 图 (小型跳转贴图 linkImg): 选中跳转时替换其贴图; 否则新建一个带贴图的跳转
    // 存 worldmaps/<名>_link_<id>.png, 图默认放在画布中央, 拖动摆放后在表单里填目标区域建关联
    const R = S.region;
    if (!file || !R) { toast("先载入区域"); return; }
    if (!R.custom) { toast("官方区域请先「保存区域」转为自定义 JSON, 再上传 Link 图"); return; }
    const dataURL = await new Promise((res, rej) => {
      const rd = new FileReader();
      rd.onload = () => res(rd.result); rd.onerror = () => rej(new Error("读取文件失败"));
      rd.readAsDataURL(file);
    });
    const sel = (S.wedit.on && S.wedit.sel && S.wedit.sel.kind === "link")
      ? R.links.find(x => x.id === S.wedit.sel.id) : null;
    let l;
    if (sel) {
      l = sel;  // 已选中跳转: 直接替换它的贴图
    } else {
      l = { id: nextWorldId(R.links), pos: [0, 0], linkMap: "WorldMap", toolTip: "" };
      R.links.push(l);
      S.wedit.sel = { kind: "link", id: l.id }; S.worldSelLink = l.id;
    }
    const r = await postJSON("/api/worldmap/upload", { name: R.name, kind: "link", linkId: l.id, data: dataURL.split(",")[1] });
    l.img = { url: r.url, w: r.w, h: r.h, origin: [Math.round(r.w / 2), Math.round(r.h / 2)] };
    l.pos = [-l.img.origin[0], -l.img.origin[1]];  // 图默认居中放在画布中央
    delete l.baseOverlay;
    evictImg(r.url);
    await loadImage(r.url);
    if (!S.wedit.on) $("btnWorldEdit").click();  // 自动进编辑模式, 方便拖动摆放
    renderWorldEditForm(); drawWorld();
    toast("Link 图已上传 " + r.w + "×" + r.h + " — " + (sel ? "已替换选中跳转的贴图" : "已新建跳转 (图居中)") +
          ", 拖到合适位置, 在表单「目标区域」填关联, 记得保存区域");
  }
  async function saveWorldRegion() {
    const R = S.region; if (!R) return;
    prepareLinkOverlays();  // 确保 baseOverlay (常态美术缺失) 标记已计算, 导入客户端时据此烙底图
    let name = R.name;
    if (!R.custom) {
      const inp = prompt("该区域来自官方 WZ。以自定义 JSON 保存后会优先显示。\n留空原名直接覆盖, 或输入新名另存:", R.name + "_custom");
      if (inp === null) return;
      if (inp.trim()) name = inp.trim();
    }
    const body = {
      name,
      region: {
        parentMap: R.parentMap || "WorldMap",
        base: R.base || null,
        merge: R.merge || undefined,
        spots: [
          ...R.spots.map(s => ({ id: s.id, spot: [...s.spot], type: s.type, title: s.title || "", maps: [...(s.maps || [])] })),
          ...(R.merge && R.deletedSpotIds ? R.deletedSpotIds.map(id => ({ id, deleted: true })) : []),
        ],
        links: [
          ...R.links.map(l => ({
            id: l.id,
            pos: l.pos ? [...l.pos] : (l.img && l.img.origin ? [-l.img.origin[0], -l.img.origin[1]] : [0, 0]),
            img: l.img ? { ...l.img } : undefined,
            hit: l.hit ? [...l.hit] : undefined,
            linkMap: l.linkMap, toolTip: l.toolTip || "",
            baseOverlay: l.baseOverlay === true ? true : undefined,
            hoverOnly: l.hoverOnly === true ? true : undefined,
          })),
          ...(R.merge && R.deletedLinkIds ? R.deletedLinkIds.map(id => ({ id, deleted: true })) : []),
        ],
      },
    };
    try {
      await postJSON("/api/worldmap/save", body);
      R.name = name; R.custom = true;
      toast("已保存 worldmaps/" + name + ".json");
      await loadWorld(name);
    } catch (e) { toast("保存失败: " + e.message); }
  }
  async function importWorldClient(skipBase) {
    const R = S.region; if (!R) return;
    if (!R.custom) { toast("当前是官方区域 (无自定义 JSON)。请先在编辑模式保存为自定义区域"); return; }
    const scope = skipBase
      ? "仅导入点位 (MapList) 与跳转 (MapLink), 不替换客户端已有底图 BaseImg"
      : "导入底图 (BaseImg) + 点位 + 跳转";
    if (!confirm("把「" + R.name + "」写入游戏客户端 Data/Map/WorldMap/" + R.name + ".img?\n" +
      "本次: " + scope + "\n" +
      "官方同名 img 会原位合并修改 (首次导入自动备份 .webbak); 新区域按模板新建。\n导入后需重启游戏客户端才能看到效果。")) return;
    try {
      const r = await postJSON("/api/worldmap/import", { region: R.name, skipBase: skipBase === true });
      toast("已导入客户端: " + r.region + " (" + (r.mode === "new" ? "新建" : "合并") +
            ", " + r.pixels + " 张贴图" + (r.baseWritten === false ? ", 未动底图" : "") +
            (r.backup ? ", 备份 " + r.backup.replace(/^.*[\\\\/]/, "") : "") + ")");
    } catch (e) { toast("导入失败: " + e.message); }
  }
  function bindWorldEditUI() {
    $("btnWorldEdit").onclick = () => {
      if (!S.region) { toast("先载入区域"); return; }
      S.wedit.on = !S.wedit.on;
      S.wedit.pending = null; S.wedit.drag = null;
      $("worldCanvas").style.cursor = S.wedit.on ? "crosshair" : "";
      syncWorldEditButtons(); renderWorldEditForm(); drawWorld();
      if (S.wedit.on) toast("编辑模式: 拖动点位/跳转调整位置; 选中带图跳转后可拖边角手柄拉伸缩放; ＋按钮后在画布点击落位");
    };
    $("btnAddSpot").onclick = () => {
      S.wedit.pending = S.wedit.pending === "spot" ? null : "spot";
      syncWorldEditButtons();
      if (S.wedit.pending) toast("在画布空白处点击放置点位");
    };
    $("btnAddLink").onclick = () => {
      S.wedit.pending = S.wedit.pending === "link" ? null : "link";
      syncWorldEditButtons();
      if (S.wedit.pending) toast("在画布空白处点击放置跳转");
    };
    $("btnDelSel").onclick = deleteWorldSelection;
    $("btnWorldBase").onclick = () => { if (!S.region) { toast("先载入区域"); return; } $("worldBaseFile").click(); };
    $("btnWorldLinkImg") && ($("btnWorldLinkImg").onclick = () => { if (!S.region) { toast("先载入区域"); return; } const lf = $("worldLinkFile"); if (lf) lf.click(); });
    $("worldBaseFile").onchange = e => {
      const f = e.target.files[0];
      e.target.value = "";
      if (f) uploadWorldBase(f).catch(err => toast(err.message));
    };
    $("worldLinkFile") && ($("worldLinkFile").onchange = e => {
      const f = e.target.files[0];
      e.target.value = "";
      if (f) uploadWorldLinkImg(f).catch(err => toast(err.message));
    });
    $("btnWorldSave").onclick = () => saveWorldRegion().catch(e => toast(e.message));
    $("btnWorldHistory").onclick = async () => {
      if (!S.region) { toast("先载入区域"); return; }
      try {
        const r = await fetch("/api/worldmap/history?name=" + encodeURIComponent(S.region.name)).then(x => x.json());
        const box = $("worldEditForm"); box.innerHTML = "";
        const head = document.createElement("div"); head.className = "hint";
        head.textContent = r.items?.length
          ? `「${S.region.name}」保存历史 ${r.items.length} 份 — 点「恢复」回滚 (恢复前自动备份当前版)`
          : "暂无历史记录 — 每次保存区域/删除区域时自动生成快照";
        box.appendChild(head);
        for (const it of (r.items || [])) {
          const row = document.createElement("div"); row.className = "row";
          const lb = document.createElement("label"); lb.style.flex = "1";
          lb.textContent = `${it.time} · ${(it.size / 1024).toFixed(1)}KB${it.file.includes("-deleted") ? " · 删除前" : ""}`;
          const btn = document.createElement("button"); btn.textContent = "恢复";
          btn.onclick = async () => {
            if (!confirm("把区域「" + S.region.name + "」回滚到 " + it.time + " 的快照?")) return;
            try {
              const res = await postJSON("/api/worldmap/history/restore", { name: S.region.name, file: it.file });
              if (res.ok) { toast("已恢复 " + it.time + " — 重新载入区域"); await loadWorld(S.region.name); }
              else toast("恢复失败: " + (res.error || "未知错误"));
            } catch (err) { toast("恢复失败: " + err.message); }
          };
          row.appendChild(lb); row.appendChild(btn); box.appendChild(row);
        }
      } catch (e) { toast("读取历史失败: " + e.message); }
    };
    $("btnWorldImport").onclick = () => importWorldClient(false).catch(e => toast(e.message));
    $("btnWorldImportNoBase") && ($("btnWorldImportNoBase").onclick = () => importWorldClient(true).catch(e => toast(e.message)));
    document.addEventListener("keydown", e => {
      if (!S.wedit.on) return;
      const tag = (document.activeElement && document.activeElement.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "Escape") {
        // Esc: 取消待放置 / 取消选中 (再次 Esc 无操作)
        S.wedit.pending = null; S.wedit.sel = null; S.selectedSpot = -1; S.worldSelLink = -1;
        syncWorldEditButtons(); renderWorldEditForm(); renderSpotList(); drawWorld();
      }
      if (!S.wedit.sel) return;
      if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); deleteWorldSelection(); }
    });
  }

  function bindUI() {
    for (const b of document.querySelectorAll(".tab")) {
      b.onclick = () => {
        S.tab = b.dataset.tab;
        document.querySelectorAll(".tab").forEach(x => x.classList.toggle("on", x === b));
        document.querySelectorAll(".pane").forEach(p => p.classList.toggle("on", p.id === "pane-" + S.tab));
        if (S.tab === "mini") drawMini(); else if (S.tab === "world") drawWorld();
      };
    }
    $("btnLoad").onclick = () => {
      const id = $("mapInput").value.trim();
      if (/^\d{9}$/.test(id)) loadMini(id).catch(e => toast(e.message));
      else toast("请输入 9 位地图编号");
    };
    for (const b of $("miniMode").querySelectorAll(".chip")) b.onclick = () => {
      S.miniMode = b.dataset.mode;
      $("miniMode").querySelectorAll(".chip").forEach(x => x.classList.toggle("on", x === b));
      if (S.miniMode === "overlay" && !S.miniLayers.fh && !S.miniLayers.lr) {
        S.miniLayers.fh = S.miniLayers.lr = S.miniLayers.portal = true;
        syncLayerChips();
      }
      drawMini();
    };
    for (const b of $("miniZoom").querySelectorAll(".chip")) b.onclick = () => {
      S.miniZoom = +b.dataset.z;
      $("miniZoom").querySelectorAll(".chip").forEach(x => x.classList.toggle("on", x === b));
      drawMini();
    };
    const syncLayerChips = () => $("miniLayers").querySelectorAll(".chip")
      .forEach(x => x.classList.toggle("on", !!S.miniLayers[x.dataset.l]));
    for (const b of $("miniLayers").querySelectorAll(".chip")) b.onclick = () => {
      S.miniLayers[b.dataset.l] = !S.miniLayers[b.dataset.l]; syncLayerChips(); drawMini();
    };
    $("btnPos").onclick = () => {
      S.player = { x: +$("px").value || 0, y: +$("py").value || 0 }; drawMini();
    };
    $("btnMiniReload").onclick = () => loadMini(S.mapId).catch(e => toast(e.message));
    $("btnMiniExport").onclick = () => {
      const a = document.createElement("a");
      a.download = S.mapId + "_minimap.png";
      a.href = $("miniCanvas").toDataURL("image/png"); a.click();
      toast("已导出小地图 PNG");
    };
    $("regionSel").onchange = e => loadWorld(e.target.value).catch(err => toast(err.message));
    for (const b of $("worldZoom").querySelectorAll(".chip")) b.onclick = () => {
      S.worldZoom = +b.dataset.z;
      $("worldZoom").querySelectorAll(".chip").forEach(x => x.classList.toggle("on", x === b));
      drawWorld();
    };
    $("btnLocate").onclick = () => locateMap(true).catch(e => toast(e.message));
    $("btnWorldReset").onclick = () => { S.worldZoom = 1; S.worldPan = { x: 0, y: 0 }; drawWorld(); };
    bindWorldEditUI();
    window.addEventListener("resize", () => { drawMini(); drawWorld(); });
  }

  async function init() {
    const qs = new URLSearchParams(location.search);
    S.mapId = (qs.get("map") || "100010000").trim();
    $("backEditor").href = "/?map=" + encodeURIComponent(S.mapId);
    bindUI(); bindMiniPointer(); bindWorldPointer();
    const tab = qs.get("tab");
    if (tab && ["mini", "world", "doc"].includes(tab)) {
      document.querySelector(`.tab[data-tab="${tab}"]`).click();
    }
    const mode = qs.get("mode");
    if (mode && ["original", "overlay", "regen"].includes(mode)) {
      document.querySelector(`#miniMode .chip[data-mode="${mode}"]`).click();
    }
    try { await loadMini(S.mapId); } catch (e) { toast("小地图载入失败: " + e.message); }
    try { await locateMap(true); } catch (e) { toast("大地图载入失败: " + e.message); }
  }
  // 调试/自动化验证钩子 (只读): 暴露大地图状态与坐标换算
  window.__WM = { S: S, wScreen: wScreen, s2w: s2w, linkAt: linkAt, loadWorld: loadWorld, locateMap: locateMap };
  init();
})();
