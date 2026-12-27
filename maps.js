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
    imgs: new Map(), readyImgs: new Map(),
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
  function getImg(url) {
    if (!url) return Promise.resolve(null);
    if (S.imgs.has(url)) return S.imgs.get(url);
    const p = new Promise(resolve => {
      const im = new Image();
      im.onload = () => { S.readyImgs.set(url, im); resolve(im); };
      im.onerror = () => resolve(null);
      im.src = url;
    });
    S.imgs.set(url, p);
    return p;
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
    const mm = S.mini, c = mm.canvas;
    const s = mm.scale || 1 / (1 << (mm.mag || 4));
    return [(x - mm.centerX) * s + c.w / 2, (y - mm.centerY) * s + c.h / 2];
  }
  function m2w(mx, my) {
    const mm = S.mini, c = mm.canvas;
    const s = mm.scale || 1 / (1 << (mm.mag || 4));
    return [(mx - c.w / 2) / s + mm.centerX, (my - c.h / 2) / s + mm.centerY];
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
    S.player = { x: mm.centerX || 0, y: mm.centerY || 0 };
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

  function drawWorld() {
    const R = S.region; if (!R) return;
    const cv = $("worldCanvas"), st = $("worldStage"), z = S.worldZoom;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(st.clientWidth * dpr); cv.height = Math.round(st.clientHeight * dpr);
    cv.style.width = st.clientWidth + "px"; cv.style.height = st.clientHeight + "px";
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, st.clientWidth, st.clientHeight);
    const img = rec => rec && S.readyImgs.get(rec.url);
    const drawCanvas = (rec, dx, dy) => {
      const im = img(rec);
      if (im) g.drawImage(im, dx, dy, rec.w * z, rec.h * z);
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
    //    linkImg 是高亮版贴图, 与游戏一致: 平时只显示底图横幅, 悬停时叠加高亮图 (变色)。
    //    自定义区域无 linkImg, 用 pos 画可点击标记。
    for (const l of R.links) {
      let px, py, w = 0, h = 0;
      if (l.img && l.img.origin) {
        px = wScreen(-l.img.origin[0], -l.img.origin[1])[0];
        py = wScreen(-l.img.origin[0], -l.img.origin[1])[1];
        w = l.img.w * z; h = l.img.h * z;
        if (S.worldHoverLink === l.id || S.worldSelLink === l.id) drawCanvas(l.img, px, py);
      } else if (l.pos) {
        [px, py] = wScreen(l.pos[0], l.pos[1]);
        w = h = 26 * z;
        const hot = S.worldHoverLink === l.id || S.worldSelLink === l.id;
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
      g.strokeStyle = (S.worldHoverLink === l.id || S.worldSelLink === l.id) ? "rgba(255,225,120,.95)" : "rgba(255,215,110,.3)";
      g.lineWidth = (S.worldHoverLink === l.id || S.worldSelLink === l.id) ? 2 : 1;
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
    // 5. 编辑模式选中标记
    if (S.wedit.on && S.wedit.sel) {
      const obj = wEditSelObj();
      if (obj) {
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
  function linkTL(l) {
    // canvas origin 锚点对齐底图 origin 点 → top-left = -origin
    return l.img && l.img.origin ? [-l.img.origin[0], -l.img.origin[1]] : null;
  }
  function linkAt(u, v) {
    for (const l of S.region.links) {
      let tl, w, h;
      if (l.img && l.img.origin) { tl = linkTL(l); w = l.img.w; h = l.img.h; }
      else if (l.pos) { tl = l.pos; w = h = 26; }
      else continue;
      if (u >= tl[0] && u <= tl[0] + w && v >= tl[1] && v <= tl[1] + h) return l;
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

  function bindWorldPointer() {
    const cv = $("worldCanvas");
    cv.addEventListener("pointerdown", e => {
      if (!S.region || e.button === 2) return;
      cv.setPointerCapture(e.pointerId);
      const r = cv.getBoundingClientRect();
      const [u, v] = s2w(e.clientX - r.left, e.clientY - r.top);
      if (S.wedit.on && e.button === 0) {
        // 编辑模式: 命中点位/自定义跳转 → 开始拖动
        const hitLink = linkAt(u, v);
        if (hitLink && hitLink.pos) {
          S.wedit.drag = { kind: "link", obj: hitLink, dx: hitLink.pos[0] - u, dy: hitLink.pos[1] - v, moved: false };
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
        else d.obj.pos = [Math.round(u + d.dx), Math.round(v + d.dy)];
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
      // 悬停跳转图标高亮 (与游戏"变色"行为一致)
      const r = cv.getBoundingClientRect(), [u, v] = s2w(e.clientX - r.left, e.clientY - r.top);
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
      if (d) {
        S.wedit.drag = null;
        if (d.moved) { renderWorldEditForm(); }
        return;
      }
      const wd = S.worldDrag; S.worldDrag = null;
      if (!wd || !S.region || wd.moved) return;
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
  function deleteWorldSelection() {
    const w = S.wedit; if (!w.on || !w.sel || !S.region) return;
    if (w.sel.kind === "spot") {
      S.region.spots = S.region.spots.filter(x => x.id !== w.sel.id);
      S.selectedSpot = -1;
    } else {
      S.region.links = S.region.links.filter(x => x.id !== w.sel.id);
      S.worldSelLink = -1;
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
    $("btnAddSpot").classList.toggle("on", w.pending === "spot");
    $("btnAddLink").classList.toggle("on", w.pending === "link");
  }
  async function uploadWorldBase(file) {
    if (!file || !S.region) return;
    if (!S.wedit.on) $("btnWorldEdit").click();
    let R = S.region;
    if (!R.custom) {
      // 官方区域 → 转为自定义草稿 (复制点位与跳转布局)
      const name = prompt("官方区域不能直接覆盖, 请输入新自定义区域名 (字母开头):", R.name + "_custom");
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
    const dataURL = await new Promise((res, rej) => {
      const rd = new FileReader();
      rd.onload = () => res(rd.result); rd.onerror = () => rej(new Error("读取文件失败"));
      rd.readAsDataURL(file);
    });
    const r = await postJSON("/api/worldmap/upload", { name: R.name, data: dataURL.split(",")[1] });
    R.base = { url: r.url, w: r.w, h: r.h, origin: [Math.round(r.w / 2), Math.round(r.h / 2)] };
    await loadImage(r.url);
    renderWorldEditForm(); drawWorld();
    toast("底图已上传 " + r.w + "×" + r.h + " — 记得保存区域");
  }
  async function saveWorldRegion() {
    const R = S.region; if (!R) return;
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
        spots: R.spots.map(s => ({ id: s.id, spot: [...s.spot], type: s.type, title: s.title || "", maps: [...(s.maps || [])] })),
        links: R.links.map(l => ({
          id: l.id,
          pos: l.pos ? [...l.pos] : (l.img && l.img.origin ? [-l.img.origin[0], -l.img.origin[1]] : [0, 0]),
          linkMap: l.linkMap, toolTip: l.toolTip || "",
        })),
      },
    };
    try {
      await postJSON("/api/worldmap/save", body);
      R.name = name; R.custom = true;
      toast("已保存 worldmaps/" + name + ".json");
      await loadWorld(name);
    } catch (e) { toast("保存失败: " + e.message); }
  }
  function bindWorldEditUI() {
    $("btnWorldEdit").onclick = () => {
      if (!S.region) { toast("先载入区域"); return; }
      S.wedit.on = !S.wedit.on;
      S.wedit.pending = null; S.wedit.drag = null;
      $("worldCanvas").style.cursor = S.wedit.on ? "crosshair" : "";
      syncWorldEditButtons(); renderWorldEditForm(); drawWorld();
      if (S.wedit.on) toast("编辑模式: 拖动点位/跳转调整位置; ＋按钮后在画布点击落位");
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
    $("worldBaseFile").onchange = e => {
      const f = e.target.files[0];
      e.target.value = "";
      if (f) uploadWorldBase(f).catch(err => toast(err.message));
    };
    $("btnWorldSave").onclick = () => saveWorldRegion().catch(e => toast(e.message));
    document.addEventListener("keydown", e => {
      if (!S.wedit.on || !S.wedit.sel) return;
      const tag = (document.activeElement && document.activeElement.tagName) || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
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
  init();
})();
