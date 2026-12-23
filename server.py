# -*- coding: utf-8 -*-
"""
webmap/server.py - 冒险岛地图 Web 编辑器后端
复用 wzimg.py 编解码器: 直接读写客户端散装 img + 服务端 XML, 双端同步。
运行: python -X utf8 -I server.py  → http://127.0.0.1:8085
"""
import json
import os
import sys
import threading
import time
import re as regex_mod
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs
from xml.etree import ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import wzimg  # noqa

GMS = r"E:\ZCodeWS\MXD\GMS083"
EDITABLE_MAP = "100010000"   # 默认地图 (未指定 map 时); 可编辑范围见 is_editable()
CUSTOM_MAPS_FILE = os.path.join(HERE, "..", "scripts", "custom_maps.txt")   # 自制图清单 = 可编辑白名单 (与 check_map_ready.py --all 同一份)
CLI_IMG = GMS + r"\client\BeiDou-Client\Data\Map\Map\Map1\100010000.img"
SRV_XML = GMS + r"\server\gms-server\wz\Map.wz\Map\Map1\100010000.img.xml"
SRV_XML_ZH = GMS + r"\server\gms-server\wz-zh-CN\Map.wz\Map\Map1\100010000.img.xml"


def map_img_path(mid):
    """地图 id → 客户端散装 img 路径 (Map1..Map9 按首位数字分目录)"""
    if not regex_mod.match(r"^\d{9}$", mid or ""):
        raise ValueError("非法地图 id: " + str(mid))
    return os.path.join(GMS, "client", "BeiDou-Client", "Data", "Map", "Map", "Map" + mid[0], mid + ".img")


def map_srv_xml(mid):
    return os.path.join(GMS, "server", "gms-server", "wz", "Map.wz", "Map", "Map" + mid[0], mid + ".img.xml")


def map_srv_xml_zh(mid):
    return os.path.join(GMS, "server", "gms-server", "wz-zh-CN", "Map.wz", "Map", "Map" + mid[0], mid + ".img.xml")


def load_editable_maps():
    """可编辑白名单 = scripts/custom_maps.txt (每行一个编号, # 注释, 与 check_map_ready 同一解析规则)。
    每次调用重读, 改清单无需重启; 清单缺失/为空时保底 EDITABLE_MAP。"""
    ids = []
    try:
        with open(CUSTOM_MAPS_FILE, encoding="utf-8-sig") as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and line.isdigit():
                    ids.append(line.zfill(9))
    except OSError:
        pass
    if EDITABLE_MAP not in ids:
        ids.append(EDITABLE_MAP)
    return ids


def is_editable(mid):
    return str(mid) in load_editable_maps()


SPRITES = os.path.join(HERE, "sprites")
ACC1_IMG = GMS + r"\client\BeiDou-Client\Data\Map\Obj\acc1.img"
ACC1_SPRITES = os.path.join(SPRITES, "Obj_acc1")
SCALE_CACHE = os.path.join(HERE, "baked_scales.json")
DRAFT_DIR = os.path.join(HERE, "drafts")
WZ_XML = os.path.join(GMS, "server", "gms-server", "wz")
WZCLI_DIR = os.path.abspath(os.path.join(GMS, "..", "tools", "wzcli"))
IV = "GMS"
SAVE_LOCK = threading.Lock()

LOCK = threading.Lock()


def xml_frame_delays(rel):
    """rel 如 'Obj/houseGS.img' → {'<set>/<路径>': delay}。从服务端 XML 提取
    帧节点(canvas/imgdir 下的 int delay 子节点)的延时值。键格式与 wzcli manifest 一致:
    <img文件名去后缀>/<img内相对路径>。"""
    first = rel.split("/")[0]
    if first in ("Obj", "Back", "Tile", "Map"):
        xmlp = os.path.join(WZ_XML, "Map.wz", *rel.split("/")) + ".xml"
    elif first in ("Mob", "Npc"):
        xmlp = os.path.join(WZ_XML, first + ".wz", rel.split("/")[-1] + ".xml")
    else:
        return {}
    if not os.path.isfile(xmlp):
        return {}
    setname = rel.split("/")[-1][:-4]
    delays = {}

    def walk(el, path):
        if el.tag == "int" and el.get("name") == "delay":
            delays[path] = int(el.get("value", "0") or 0)
            return
        childpath = path + "/" + el.get("name") if path else el.get("name")
        for c in el:
            walk(c, childpath)

    try:
        tree = ET.parse(xmlp)
    except Exception:
        return {}
    walk(tree.getroot(), "")
    # walk 把根 <imgdir name="xxx.img"> 的 name 也拼进去了 (形如 "xxx.img/.../delay")
    prefix = setname + ".img/"
    out = {}
    for p, v in delays.items():
        if p.startswith(prefix):
            out[setname + "/" + p[len(prefix):]] = v
    return out


def export_img_sprites(rel):
    """rel 如 'Obj/houseGS.img' → 导出 PNG + manifest 到缓存目录, 返回 (out_dir 名, manifest)。
    manifest.json 里合并 delay (服务端 XML 提取), 像素/origin 由 wzcli 导出。
    每次调用都补合 delay (旧缓存也能拿到), 仅在缺失时回写文件。"""
    out_dir = os.path.join(SPRITES, rel.replace("/", "_")[:-4])
    mf = os.path.join(out_dir, "manifest.json")
    if not os.path.isfile(mf):
        src_img = img_abs_path(rel)
        if src_img is None:
            raise FileNotFoundError(rel)
        r = subprocess.run([os.path.join(WZCLI_DIR, "wzcli.exe"), "exportpng", src_img, out_dir],
                           capture_output=True, text=True, cwd=WZCLI_DIR)
        if not os.path.isfile(mf):
            raise RuntimeError("export failed: " + (r.stdout or "") + (r.stderr or "")[-200:])
    m = json.loads(open(mf, encoding="utf-8-sig").read())
    d = xml_frame_delays(rel)
    changed = False
    if d:
        for k, rec in m.items():
            if k in d and rec.get("delay") != d[k]:
                rec["delay"] = d[k]
                changed = True
    if changed:
        with open(mf, "w", encoding="utf-8") as f:
            json.dump(m, f, ensure_ascii=False)
    return os.path.basename(out_dir), m


def img_abs_path(rel):
    """rel → 客户端散装 img 绝对路径; 不存在返回 None。Map.wz 下的 (Obj/Back/Tile/Map)
    在 Data\\Map\\, 其余 (Mob/Npc/…) 在 Data\\ 直属。"""
    first = rel.split("/")[0]
    sub = "Map" if first in ("Obj", "Back", "Tile", "Map") else ""
    p = os.path.join(GMS, "client", "BeiDou-Client", "Data", sub, rel.replace("/", os.sep))
    return p if os.path.exists(p) else None


def node_to_json(n):
    if n.kind in ("sub", "imgroot"):
        return {"kind": "sub", "name": n.name, "children": [node_to_json(c) for c in n.children]}
    if n.kind == "canvas":
        return {"kind": "canvas", "name": n.name}
    if n.kind == "vector":
        return {"kind": "vector", "name": n.name, "value": list(n.value)}
    return {"kind": n.kind, "name": n.name, "value": n.value}


def json_to_node(j):
    if j["kind"] == "sub":
        return wzimg.Node(j.get("name", ""), "sub", children=[json_to_node(c) for c in j.get("children", [])])
    if j["kind"] == "canvas":
        return wzimg.Node(j.get("name", ""), "canvas", png_raw=b"")
    if j["kind"] == "vector":
        v = j.get("value", [0, 0])
        return wzimg.Node(j["name"], "vector", (int(v[0]), int(v[1])))
    k = j["kind"]
    v = j.get("value")
    if k == "int":
        v = int(v)
    elif k == "string":
        v = str(v if v is not None else "")
    return wzimg.Node(j["name"], k, v)


def img_layers_json(mid=None):
    """解析客户端 img, 输出可编辑 JSON (仅结构字段; canvas 全部保留在写回路径)"""
    path = map_img_path(mid) if mid else CLI_IMG
    root = wzimg.parse_img(open(path, "rb").read(), IV)
    layers = []
    for li in range(8):
        lay = root.get(str(li))
        if lay is None:
            continue
        layers.append({
            "name": str(li),
            "info": node_to_json(lay.get("info")) if lay.get("info") else None,
            "obj": node_to_json(lay.get("obj")) if lay.get("obj") else None,
            "tile": node_to_json(lay.get("tile")) if lay.get("tile") else None,
        })
    sections = {}
    # ladderRope 必须下发: 前端的绳梯显示/拾取/拖动/画绳画梯全靠它 (此前漏了, 导致所有图都提示"地图无 ladderRope 节点")
    for sec in ("life", "portal", "foothold", "seat", "back", "ladderRope", "reactor", "miniMap", "info"):
        s = root.get(sec)
        sections[sec] = node_to_json(s) if s else None
    return {"layers": layers, "sections": sections}


def renumber_indexed(children, start=0):
    """把按下标命名的条目按现有顺序重排成连续编号。
    客户端按 "start","start+1",… 逐个取条目: 编号缺位 (典型: 往空容器放第一个元素被命名成 "1"、没有 "0")
    会取到空节点 → 进图崩 0x80004003。官方 Map1 全量统计: back/life/portal/seat/reactor 与各层 obj/tile
    一律 0..n-1, ladderRope 一律 1..n。条目名不全是数字时原样不动 (交给 check_map_ready 报阻断)。"""
    if not all(c.name.isdigit() for c in children):
        return False
    changed = False
    for i, c in enumerate(children):
        want = str(i + start)
        if c.name != want:
            c.name = want
            changed = True
    return changed


def apply_layer_edits(root, layers_json):
    """把前端送回的 layers JSON 应用到解析树: 逐层重建 obj/tile/info"""
    for lj in layers_json:
        li = lj["name"]
        lay = root.get(li)
        if lay is None:
            continue
        # info: 改 tS 等字段值; 自制图各层 info 原为空, 放地块后前端补的 tS 必须能新建写入
        info_j = lj.get("info")
        if info_j and info_j.get("children"):
            cur_info = lay.get("info")
            if cur_info is None:
                cur_info = wzimg.Node("info", "sub")
                lay.children.insert(0, cur_info)
            for c in info_j["children"]:
                ex = cur_info.get(c["name"])
                if ex is not None:
                    if c.get("value") is not None:
                        ex.value = c["value"]
                else:
                    cur_info.children.append(json_to_node(c))
        # obj/tile: 全量重建 (canvas 不涉及)。sc 是编辑器草稿缩放字段, 绝不写入 img
        for sec in ("obj", "tile"):
            sec_j = lj.get(sec)
            if sec_j is None:
                continue
            new_kids = []
            for c in sec_j.get("children", []):
                if c["kind"] == "sub":
                    c["children"] = [x for x in c.get("children", []) if x.get("name") != "sc"]
                    if sec == "obj":
                        # 旧草稿 l2 可能带帧号 (如 "0/0"、"21/0"), 客户端需要单段 l2, 写入前归一
                        for x in c["children"]:
                            if x.get("name") == "l2" and isinstance(x.get("value"), str) and "/" in x["value"]:
                                x["value"] = x["value"].split("/")[0]
                    new_kids.append(json_to_node(c))
            container = lay.get(sec)
            if container is None:
                container = wzimg.Node(sec, "sub")
                lay.children.append(container)
            renumber_indexed(new_kids)   # obj/tile 条目名 = 0..n-1
            container.children = new_kids


def apply_section_edits(root, sections_json):
    for sec in ("life", "portal", "foothold", "seat", "back", "ladderRope"):
        sj = sections_json.get(sec)
        if sj is None:
            continue
        container = root.get(sec)
        if container is None:
            continue
        new_kids = []
        for c in sj.get("children", []):
            if c["kind"] in ("sub", "vector"):
                if sec == "back":
                    # 官方 back.front 只有 0/1 (2 等非法值客户端不认), 写入前归一到 0
                    for x in c.get("children", []):
                        if x.get("name") == "front" and str(x.get("value")) not in ("0", "1"):
                            x["value"] = 0
                new_kids.append(json_to_node(c))
        if sec != "foothold":   # foothold 的条目名是全局唯一 id (被 prev/next 与 life.fh 引用), 不能重排
            renumber_indexed(new_kids, 1 if sec == "ladderRope" else 0)
        container.children = new_kids


def sync_xml_from_img(mid=None):
    """以客户端 img 为准重建服务端 XML (canvas 置空)"""
    path = map_img_path(mid) if mid else CLI_IMG
    root = wzimg.parse_img(open(path, "rb").read(), IV)

    def to_el(n, root_name):
        if n.kind == "imgroot":
            el = ET.Element("imgdir", {"name": root_name})
        elif n.kind == "sub":
            el = ET.Element("imgdir", {"name": n.name})
        elif n.kind == "canvas":
            el = ET.Element("canvas", {"name": n.name})
        else:
            tag = {"int": "int", "short": "short", "string": "string", "float": "float",
                   "double": "double", "vector": "vector", "null": "null", "uol": "uol"}.get(n.kind, "int")
            el = ET.Element(tag, {"name": n.name})
            if n.kind == "vector":
                el.set("x", str(n.value[0])); el.set("y", str(n.value[1]))
            elif n.kind == "string":
                el.set("value", n.value or "")
            else:
                el.set("value", str(n.value if n.value is not None else 0))
        if n.kind in ("imgroot", "sub", "canvas"):
            for c in n.children:
                el.append(to_el(c, root_name))
        return el

    el = to_el(root, (mid or EDITABLE_MAP) + ".img")
    wzimg._indent(el)
    # 服务端 language=zh-CN 时优先读 wz-zh-CN/ (该图没有才回落 wz/), 自制图两份都有 → 必须两份同步;
    # 只写 wz/ 的话服务端仍在用 wz-zh-CN/ 里的旧数据, 客户端与服务端的立足点/传送门会对不上
    paths = [map_srv_xml(mid), map_srv_xml_zh(mid)] if mid else [SRV_XML, SRV_XML_ZH]
    for p in paths:
        os.makedirs(os.path.dirname(p), exist_ok=True)
        ET.ElementTree(el).write(p, encoding="utf-8", xml_declaration=True)


# ---------- 草稿箱 ----------
def draft_path(name):
    if not regex_mod.match(r"^[0-9A-Za-z_.-]+\.json$", name or ""):
        raise ValueError("非法草稿名: " + str(name))
    p = os.path.abspath(os.path.join(DRAFT_DIR, name))
    if os.path.dirname(p) != os.path.abspath(DRAFT_DIR):
        raise ValueError("非法草稿路径")
    return p


def draft_summary(fp):
    name = os.path.basename(fp)
    try:
        j = json.loads(open(fp, encoding="utf-8").read())
    except Exception:
        return {"file": name, "map": "?", "ts": os.path.getmtime(fp), "size": os.path.getsize(fp),
                "note": "(损坏)", "objs": 0, "tiles": 0, "error": True}
    objs = tiles = 0
    for lj in j.get("layers", []):
        objs += len((lj.get("obj") or {}).get("children", []))
        tiles += len((lj.get("tile") or {}).get("children", []))
    return {"file": name, "map": j.get("map", "?"), "ts": j.get("ts", os.path.getmtime(fp)),
            "size": os.path.getsize(fp), "note": j.get("note", ""), "objs": objs, "tiles": tiles}


def list_drafts():
    os.makedirs(DRAFT_DIR, exist_ok=True)
    out = []
    for f in os.listdir(DRAFT_DIR):
        if f.endswith(".json"):
            out.append(draft_summary(os.path.join(DRAFT_DIR, f)))
    out.sort(key=lambda d: d.get("ts", 0), reverse=True)
    return out


def prune_drafts(mid, keep=60):
    """同一地图只保留最近 keep 份草稿, 防止草稿箱无限膨胀"""
    ds = [d for d in list_drafts() if str(d.get("map")) == str(mid)]
    for d in ds[keep:]:
        try:
            os.remove(draft_path(d["file"]))
        except OSError:
            pass


# ---------- 缩放烘焙 (导入素材 sc% → acc1 新 piece) ----------
def acc1_manifest(refresh=False):
    mfp = os.path.join(ACC1_SPRITES, "manifest.json")
    if refresh or not os.path.isfile(mfp):
        os.makedirs(ACC1_SPRITES, exist_ok=True)
        rr = subprocess.run([os.path.join(WZCLI_DIR, "wzcli.exe"), "exportpng", ACC1_IMG, ACC1_SPRITES],
                            capture_output=True, text=True, cwd=WZCLI_DIR)
        if not os.path.isfile(mfp):
            raise RuntimeError("acc1 导出失败: " + ((rr.stdout or "") + (rr.stderr or ""))[-300:])
    return json.loads(open(mfp, encoding="utf-8-sig").read())


def scale_png(src, dst, pct):
    from PIL import Image
    im = Image.open(src)
    im.load()
    if im.mode not in ("RGB", "RGBA"):
        im = im.convert("RGBA")
    w = max(1, int(round(im.width * pct / 100.0)))
    h = max(1, int(round(im.height * pct / 100.0)))
    im.resize((w, h), Image.LANCZOS).save(dst, "PNG")


def bake_obj_scales(layers_json):
    """把 obj 条目里的 sc(百分比) 烘焙成 acc1.img 新素材并改 l2。
    返回 (烘焙数, 说明)。会就地修改 layers_json (去 sc / 改 l2)。"""
    jobs = []
    for lj in layers_json:
        obj = lj.get("obj")
        if not obj:
            continue
        for ent in obj.get("children", []):
            kids = ent.get("children", []) or []
            f = {c.get("name"): c.get("value") for c in kids}
            if str(f.get("oS")) != "acc1" or str(f.get("l0")) != "custom":
                continue
            if "sc" not in f:
                continue
            sc = int(f.get("sc") or 100)
            if sc == 100:
                ent["children"] = [c for c in kids if c.get("name") != "sc"]
                continue
            if not (5 <= sc <= 500):
                raise ValueError("缩放超出范围 5-500%: " + str(sc))
            jobs.append((ent, str(f.get("l1")), str(f.get("l2")), sc))
    if not jobs:
        return 0
    if not os.path.isfile(ACC1_IMG):
        raise FileNotFoundError("acc1.img 不存在")
    bak = ACC1_IMG + ".importbak"
    if not os.path.exists(bak):
        import shutil as _sh
        _sh.copy2(ACC1_IMG, bak)

    os.makedirs(DRAFT_DIR, exist_ok=True)
    try:
        cache = json.loads(open(SCALE_CACHE, encoding="utf-8").read())
    except Exception:
        cache = {}
    manifest = acc1_manifest()
    tmp_root = os.path.join(SCALE_CACHE + ".tmp")
    os.makedirs(tmp_root, exist_ok=True)
    made = 0
    try:
        for ent, cat, l2, sc in jobs:
            existed = {k for k in manifest if k.startswith("acc1/custom/" + cat + "/" + l2 + "/")}
            if not existed:
                manifest = acc1_manifest(refresh=True)
                existed = {k for k in manifest if k.startswith("acc1/custom/" + cat + "/" + l2 + "/")}
            if not existed:
                raise ValueError("素材不存在: acc1/custom/%s/%s" % (cat, l2))
            if any(not k.endswith("/0") for k in existed):
                raise ValueError("多帧素材缩放暂不支持: acc1/custom/%s/%s" % (cat, l2))
            ck = "%s/%s@%d" % (cat, l2, sc)
            nkey = cache.get(ck)
            if nkey and ("acc1/custom/%s/%s/0" % (cat, nkey)) in manifest:
                new_l2 = str(nkey)
            else:
                src_key = "acc1/custom/%s/%s/0" % (cat, l2)
                src_png = os.path.join(ACC1_SPRITES, manifest[src_key]["png"])
                if not os.path.isfile(src_png):
                    manifest = acc1_manifest(refresh=True)
                    src_png = os.path.join(ACC1_SPRITES, manifest[src_key]["png"])
                tmp_png = os.path.join(tmp_root, "s_%d_%d.png" % (int(time.time() * 1000), len(cache)))
                scale_png(src_png, tmp_png, sc)
                before = set(manifest)
                rr = subprocess.run([os.path.join(WZCLI_DIR, "wzcli.exe"), "addpiece", ACC1_IMG,
                                     "custom", cat, tmp_png],
                                    capture_output=True, text=True, cwd=WZCLI_DIR)
                outp = (rr.stdout or "") + (rr.stderr or "")
                if "ADDED" not in outp:
                    raise RuntimeError("addpiece 失败: " + outp[-300:])
                manifest = acc1_manifest(refresh=True)
                new_keys = [k for k in manifest if k.startswith("acc1/custom/" + cat + "/")
                            and k not in before and k.endswith("/0")]
                if len(new_keys) != 1:
                    raise RuntimeError("无法确定新素材编号: %s" % (new_keys,))
                new_l2 = new_keys[0].split("/")[3]
                cache[ck] = new_l2
                made += 1
                try:
                    os.remove(tmp_png)
                except OSError:
                    pass
            for c in ent.get("children", []):
                if c.get("name") == "l2":
                    c["value"] = str(new_l2)
            ent["children"] = [c for c in ent.get("children", []) if c.get("name") != "sc"]
    finally:
        try:
            os.rmdir(tmp_root)
        except OSError:
            pass
    with open(SCALE_CACHE, "w", encoding="utf-8") as f:
        json.dump(cache, f, ensure_ascii=False, indent=1)
    return made


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send(self, code, ctype, body, cache="no-store"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if cache == "no-store":
            self.send_header("Cache-Control", "no-store, must-revalidate")
            self.send_header("Pragma", "no-cache")
        else:
            self.send_header("Cache-Control", "public, max-age=" + cache)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path).path
        try:
            if u in ("/", "/index.html"):
                body = open(os.path.join(HERE, "index.html"), "rb").read()
                self._send(200, "text/html; charset=utf-8", body)
            elif u.startswith("/sprites/") and ".." not in u:
                fp = os.path.join(SPRITES, u[len("/sprites/"):].replace("/", os.sep))
                if os.path.isfile(fp):
                    body = open(fp, "rb").read()
                    self._send(200, "image/png", body, cache="3600")
                else:
                    self._send(404, "text/plain", b"no sprite")
            elif u in ("/webmap.js",) and ".." not in u:
                fp = os.path.join(HERE, u.lstrip("/"))
                if os.path.isfile(fp):
                    self._send(200, "application/javascript", open(fp, "rb").read())
                else:
                    self._send(404, "text/plain", b"no js")
            elif u == "/api/preview":
                qs = parse_qs(urlparse(self.path).query)
                rel = qs.get("rel", [""])[0]
                if not regex_mod.match(r"^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*\.img$", rel):
                    self._send(400, "text/plain", b"bad rel"); return
                try:
                    _, m = export_img_sprites(rel)
                except Exception as e:
                    self._send(503, "text/plain", ("preview export failed: " + str(e)).encode()); return
                if not m:
                    self._send(404, "text/plain", b"empty img"); return
                # 代表帧: 优先 stand*/move/back 组, 再按路径浅→深
                def pickrank(k):
                    seg = (k.split("/") + [""])[1]
                    pref = 0
                    if seg.startswith("stand"): pref = -3
                    elif seg in ("move", "back"): pref = -2
                    elif k.endswith("/0"): pref = -1
                    return (pref, k.count("/"), k)
                keys = sorted(m.keys(), key=pickrank)
                pick = keys[0]
                fp = os.path.join(SPRITES, rel.replace("/", "_")[:-4], m[pick]["png"])
                if not os.path.isfile(fp):
                    self._send(404, "text/plain", ("png missing: " + m[pick]["png"]).encode()); return
                self._send(200, "image/png", open(fp, "rb").read(), cache="3600")
            elif u == "/api/manifests.json":
                mf = {}
                for d in os.listdir(SPRITES):
                    mfp = os.path.join(SPRITES, d, "manifest.json")
                    if os.path.isfile(mfp):
                        try:
                            mf[d] = json.loads(open(mfp, encoding="utf-8-sig").read())  # C# 写的带 BOM
                        except Exception as e:
                            print("manifest err", d, e)
                self._send(200, "application/json", json.dumps(mf).encode())
            elif u == "/api/objects":
                qs = parse_qs(urlparse(self.path).query)
                d = qs.get("dir", ["Obj"])[0]
                base = os.path.join(GMS + r"\client\BeiDou-Client\Data\Map", d)
                if not os.path.isdir(base):
                    self._send(404, "text/plain", b"no dir"); return
                items = [f[:-4] for f in os.listdir(base) if f.endswith(".img")]
                self._send(200, "application/json", json.dumps({"dir": d, "items": sorted(items)}).encode())
            elif u == "/api/names":
                qs = parse_qs(urlparse(self.path).query)
                t = qs.get("type", ["mob"])[0]
                fn = {"mob": "Mob.txt", "npc": "Npc.txt"}.get(t)
                if not fn:
                    self._send(404, "text/plain", b"bad type"); return
                fp = os.path.join(GMS, r"server\gms-server\handbook", fn)
                names = []
                import re as _re
                for line in open(fp, encoding="utf-8", errors="ignore"):
                    mm = _re.match(r"^(\d+)\s*-\s*(.+)$", line.strip())
                    if mm:
                        names.append({"id": mm.group(1), "name": mm.group(2).strip()})
                self._send(200, "application/json", json.dumps(names, ensure_ascii=False).encode())
            elif u == "/api/export":
                qs = parse_qs(urlparse(self.path).query)
                rel = qs.get("rel", [""])[0]
                if not regex_mod.match(r"^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*\.img$", rel):
                    self._send(400, "text/plain", b"bad rel"); return
                if img_abs_path(rel) is None:
                    self._send(404, "text/plain", ("img not found: " + rel).encode()); return
                try:
                    dname, m = export_img_sprites(rel)
                except Exception as e:
                    self._send(500, "text/plain", ("export failed: " + str(e)).encode()); return
                self._send(200, "application/json", json.dumps({"dir": dname, "manifest": m}).encode())
            elif u == "/api/drafts":
                self._send(200, "application/json", json.dumps({"drafts": list_drafts()}).encode())
            elif u == "/api/draft":
                qs = parse_qs(urlparse(self.path).query)
                name = qs.get("file", [""])[0]
                fp = draft_path(name)
                if not os.path.isfile(fp):
                    self._send(404, "text/plain", b"no draft"); return
                self._send(200, "application/json", open(fp, "rb").read())
            elif u == "/api/map":
                qs = parse_qs(urlparse(self.path).query)
                mid = qs.get("map", [EDITABLE_MAP])[0]
                with LOCK:
                    j = img_layers_json(mid)
                j["map"] = mid
                j["editable"] = is_editable(mid)
                self._send(200, "application/json", json.dumps(j).encode())
            elif u == "/api/client_res":
                # 客户端实际分辨率 (config.ini [general] width/height): 游戏视野预览默认对齐它
                w, h = 1280, 720
                try:
                    import configparser
                    cp = configparser.ConfigParser()
                    cp.read(os.path.join(GMS, r"client\BeiDou-Client\config.ini"), encoding="utf-8-sig")
                    w = int(cp.get("general", "width", fallback=1280))
                    h = int(cp.get("general", "height", fallback=720))
                except Exception:
                    w, h = 1280, 720
                if w <= 0 or h <= 0:
                    w, h = 1280, 720
                self._send(200, "application/json", json.dumps({"w": w, "h": h}).encode())
            elif u == "/api/maps":
                base = os.path.join(GMS, "client", "BeiDou-Client", "Data", "Map", "Map")
                ids = []
                for d in os.listdir(base):
                    dd = os.path.join(base, d)
                    if not (d.startswith("Map") and os.path.isdir(dd)):
                        continue
                    for f in os.listdir(dd):
                        if f.endswith(".img") and f[:-4].isdigit():
                            ids.append(f[:-4])
                ids.sort()
                self._send(200, "application/json", json.dumps({"maps": ids, "editable": load_editable_maps()}).encode())
            else:
                self._send(404, "text/plain", b"not found")
        except Exception as e:
            import traceback
            traceback.print_exc()
            self._send(500, "text/plain", str(e).encode())

    def do_POST(self):
        u = urlparse(self.path).path
        try:
            ln = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(ln))
            if u == "/api/custom/upload":
                import base64 as b64mod
                import tempfile
                category = str(body.get("category", "art")).strip()
                if not category.replace("-", "").replace("_", "").isalnum():
                    self._send(400, "text/plain", b"bad category"); return
                obj_img = os.path.join(GMS, "client", "BeiDou-Client", "Data", "Map", "Obj", "acc1.img")
                if not os.path.exists(obj_img):
                    self._send(404, "text/plain", b"acc1.img missing"); return
                bak = obj_img + ".importbak"           # 首次导入前自动备份原始 acc1.img
                if not os.path.exists(bak):
                    import shutil as _sh
                    _sh.copy2(obj_img, bak)
                tmpfiles = []
                try:
                    tmpdir = tempfile.mkdtemp()
                    for i, b64s in enumerate(body.get("pngs", [])):
                        tf = os.path.join(tmpdir, "p" + str(i) + ".png")
                        open(tf, "wb").write(b64mod.b64decode(b64s))
                        tmpfiles.append(tf)
                    wzcli_dir = WZCLI_DIR
                    cmdargs = [os.path.join(wzcli_dir, "wzcli.exe"), "addpiece", obj_img, "custom", category] + tmpfiles
                    rr = subprocess.run(cmdargs, capture_output=True, text=True, cwd=wzcli_dir)
                    outp = (rr.stdout or "") + (rr.stderr or "")
                    mm = regex_mod.search(r"ADDED ([0-9,]+)", outp)
                    if not mm:
                        self._send(500, "text/plain", ("addpiece failed: " + outp[-300:]).encode()); return
                finally:
                    for tf in tmpfiles:
                        try: os.remove(tf)
                        except OSError: pass
                ex = subprocess.run([os.path.join(wzcli_dir, "wzcli.exe"), "exportpng", obj_img, os.path.join(SPRITES, "Obj_acc1")], capture_output=True, text=True, cwd=wzcli_dir)
                mfpath = os.path.join(SPRITES, "Obj_acc1", "manifest.json")
                manifest = json.loads(open(mfpath, encoding="utf-8-sig").read())
                pieces = {k: {"png": v["png"], "origin": v.get("origin")} for k, v in manifest.items() if k.startswith("acc1/custom/" + category + "/")}
                self._send(200, "application/json", json.dumps({
                    "ok": True, "pieces": len(pieces), "category": category,
                    "manifest": pieces, "dir": "Obj_acc1"}).encode())
            elif u == "/api/draft/save":
                mid = str(body.get("map", EDITABLE_MAP))
                if not regex_mod.match(r"^\d{9}$", mid):
                    self._send(400, "application/json", json.dumps({"ok": False, "error": "非法地图 id"}).encode()); return
                payload = {"map": mid, "ts": time.time(), "note": str(body.get("note", ""))[:200],
                           "layers": body.get("layers", []), "sections": body.get("sections", {})}
                os.makedirs(DRAFT_DIR, exist_ok=True)
                name = "%s_%s.json" % (mid, time.strftime("%Y%m%d_%H%M%S"))
                k = 2
                while os.path.exists(draft_path(name)):
                    name = "%s_%s_%d.json" % (mid, time.strftime("%Y%m%d_%H%M%S"), k); k += 1
                with open(draft_path(name), "w", encoding="utf-8") as f:
                    json.dump(payload, f, ensure_ascii=False)
                prune_drafts(mid)
                self._send(200, "application/json", json.dumps(
                    {"ok": True, "file": name, "drafts": list_drafts()}).encode())
            elif u == "/api/draft/delete":
                fp = draft_path(str(body.get("file", "")))
                if os.path.isfile(fp):
                    os.remove(fp)
                self._send(200, "application/json", json.dumps(
                    {"ok": True, "drafts": list_drafts()}).encode())
            elif u == "/api/apply":
                mid = str(body.get("map", EDITABLE_MAP))
                if not is_editable(mid):
                    self._send(403, "application/json", json.dumps(
                        {"ok": False, "error": "只读地图: 仅自制图清单 (scripts/custom_maps.txt) 内的地图可导入双端"}).encode()); return
                layers = body.get("layers", [])
                with SAVE_LOCK:
                    baked = bake_obj_scales(layers)
                    cli_img = map_img_path(mid)
                    import shutil as _sh
                    _sh.copy2(cli_img, cli_img + ".applybak")
                    root = wzimg.parse_img(open(cli_img, "rb").read(), IV)
                    apply_layer_edits(root, layers)
                    apply_section_edits(root, body.get("sections", {}))
                    data = wzimg.write_img(root, IV)
                    open(cli_img, "wb").write(data)
                    wzimg.parse_img(open(cli_img, "rb").read(), IV)  # 自校验
                    sync_xml_from_img(mid)
                self._send(200, "application/json", json.dumps(
                    {"ok": True, "size": len(data), "baked": baked}).encode())
            elif u == "/api/save":
                mid = str(body.get("map", EDITABLE_MAP))
                if not is_editable(mid):
                    self._send(403, "application/json", json.dumps(
                        {"ok": False, "error": "只读地图: 仅自制图清单 (scripts/custom_maps.txt) 内的地图可编辑保存"}).encode()); return
                with SAVE_LOCK:
                    cli_img = map_img_path(mid)
                    # 备份当前
                    bak = cli_img + ".webbak"
                    if not os.path.exists(bak):
                        import shutil
                        shutil.copy2(cli_img, bak)
                    root = wzimg.parse_img(open(cli_img, "rb").read(), IV)
                    apply_layer_edits(root, body.get("layers", []))
                    apply_section_edits(root, body.get("sections", {}))
                    data = wzimg.write_img(root, IV)
                    open(cli_img, "wb").write(data)
                    wzimg.parse_img(open(cli_img, "rb").read(), IV)  # 自校验
                    sync_xml_from_img(mid)
                self._send(200, "application/json", json.dumps(
                    {"ok": True, "size": len(data)}).encode())
            elif u == "/api/tileset":
                mid = str(body.get("map", EDITABLE_MAP))
                if not is_editable(mid):
                    self._send(403, "application/json", json.dumps(
                        {"ok": False, "error": "只读地图: 仅自制图清单 (scripts/custom_maps.txt) 内的地图可编辑保存"}).encode()); return
                with SAVE_LOCK:
                    new_ts = str(body.get("set", ""))
                    assert new_ts.replace("_", "").isalnum(), "非法 set 名"
                    # 目标 Tile img 必须存在 (客户端按名加载原生文件)
                    tile_img = GMS + r"\client\BeiDou-Client\Data\Map\Tile" + "\\" + new_ts + ".img"
                    if not os.path.exists(tile_img):
                        raise ValueError("Tile set 不存在: " + new_ts)
                    cli_img = map_img_path(mid)
                    root = wzimg.parse_img(open(cli_img, "rb").read(), IV)
                    n = 0
                    for li in range(8):
                        lay = root.get(str(li))
                        if lay is None:
                            continue
                        info = lay.get("info")
                        if info is None:
                            continue
                        for c in info.children:
                            if c.name == "tS" and c.value != new_ts:
                                c.value = new_ts
                                n += 1
                    data = wzimg.write_img(root, IV)
                    open(cli_img, "wb").write(data)
                    sync_xml_from_img(mid)
                self._send(200, "application/json", json.dumps({"ok": True, "layers": n}).encode())
            else:
                self._send(404, "text/plain", b"not found")
        except Exception as e:
            import traceback
            traceback.print_exc()
            self._send(500, "text/plain", (str(e) + "\n" + traceback.format_exc()).encode())


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8085
    print(f"地图编辑器后端: http://127.0.0.1:{port}  (可编辑 {len(load_editable_maps())} 张自制图, 清单 {os.path.normpath(CUSTOM_MAPS_FILE)})")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
