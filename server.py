# -*- coding: utf-8 -*-
"""
webmap/server.py - 冒险岛地图 Web 编辑器后端
复用 wzimg.py 编解码器: 直接读写客户端散装 img + 服务端 XML, 双端同步。
运行: python -X utf8 -I server.py  → http://127.0.0.1:8085
"""
import json
import os
import struct
import sys
import threading
import time
import re as regex_mod
import shutil
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs
from xml.etree import ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import wzimg  # noqa

GMS = r"E:\ZCodeWS\MXD\GMS083"
EDITABLE_MAP = "100010000"   # 默认地图 (未指定 map 时); 可编辑范围见 is_editable()
CUSTOM_MAPS_FILE = os.path.join(HERE, "scripts", "custom_maps.txt")         # 仓库内置白名单 (clone 即用)
CUSTOM_MAPS_FILE_EXT = os.path.join(HERE, "..", "scripts", "custom_maps.txt")  # 本机工具链共享白名单 (与 check_map_ready.py --all 同一份)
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
    """可编辑白名单 (每行一个编号, # 注释, 与 check_map_ready 同一解析规则)。
    合并仓库内置 scripts/custom_maps.txt 与本机 ../scripts/custom_maps.txt (去重),
    改任意一份都即时生效; 两份都缺失/为空时保底 EDITABLE_MAP。"""
    ids = []
    for src in (CUSTOM_MAPS_FILE, CUSTOM_MAPS_FILE_EXT):
        if not os.path.isfile(src):
            continue
        try:
            with open(src, encoding="utf-8-sig") as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith("#") and line.isdigit():
                        mid = line.zfill(9)
                        if mid not in ids:
                            ids.append(mid)
        except OSError:
            pass
    if EDITABLE_MAP not in ids:
        ids.append(EDITABLE_MAP)
    return ids


def is_editable(mid):
    return str(mid) in load_editable_maps()


SPRITES = os.path.join(HERE, "sprites")
MAPCANVAS = os.path.join(HERE, "mapcanvases")  # 小地图/大地图 canvas PNG 缓存 (运行时生成)
ACC1_IMG = GMS + r"\client\BeiDou-Client\Data\Map\Obj\acc1.img"
ACC1_SPRITES = os.path.join(SPRITES, "Obj_acc1")
SCALE_CACHE = os.path.join(HERE, "baked_scales.json")
DRAFT_DIR = os.path.join(HERE, "drafts")
WZ_XML = os.path.join(GMS, "server", "gms-server", "wz")
WZCLI_DIR = os.path.abspath(os.path.join(GMS, "..", "tools", "wzcli"))
IV = "GMS"
SAVE_LOCK = threading.Lock()

LOCK = threading.Lock()
MANIFEST_CACHE_LOCK = threading.Lock()
MANIFEST_CACHE = {"sig": None, "body": None}


def _is_client_abort(e):
    """浏览器刷新/关闭/取消请求造成的连接中断, 属正常现象, 不打印 traceback。"""
    if isinstance(e, (ConnectionAbortedError, ConnectionResetError, BrokenPipeError)):
        return True
    return isinstance(e, OSError) and getattr(e, "winerror", None) in (10053, 10054, 10055)


def get_manifests_body():
    """合并全部 sprites/*/manifest.json; 按文件 mtime/size 签名缓存, 避免每次重复解析 1000+ 文件。"""
    sig = []
    for d in sorted(os.listdir(SPRITES)):
        p = os.path.join(SPRITES, d, "manifest.json")
        try:
            st = os.stat(p)
        except OSError:
            continue
        sig.append((d, st.st_mtime_ns, st.st_size))
    sig = tuple(sig)
    with MANIFEST_CACHE_LOCK:
        if MANIFEST_CACHE["sig"] == sig and MANIFEST_CACHE["body"] is not None:
            return MANIFEST_CACHE["body"]
        mf = {}
        for d, _, _ in sig:
            p = os.path.join(SPRITES, d, "manifest.json")
            try:
                with open(p, encoding="utf-8-sig") as f:  # C# 写的带 BOM
                    mf[d] = json.load(f)
            except Exception as e:
                print("manifest err", d, e)
        body = json.dumps(mf, separators=(",", ":")).encode()
        MANIFEST_CACHE["sig"] = sig
        MANIFEST_CACHE["body"] = body
        return body

# ---------- BGM (Sound/Bgm*.img) ----------
SOUND_DIR = os.path.join(GMS, "client", "BeiDou-Client", "Data", "Sound")
# Sound_DX8 envelope 中固定的 GUID 段 (soundHeader 去掉首字节 02, 取 34 字节)
BGM_HEADER_GUID = bytes.fromhex(
    "83eb36e44f52ce119f530020af0ba770" "8beb36e44f52ce119f530020af0ba770" "0001")
BGM_HEADER_TAIL = bytes.fromhex("819f580556c3ce11bf0100aa0055595a")
BGM_WAV_FORMAT = bytes.fromhex(
    "550002002256000010270000010000000c000100020000000a0201000000")
BGM_CUSTOM_IMG = "BgmCustom.img"
# v83 客户端 Sound_DX8.dll 兼容的 MP3 规格: MPEG-2 Layer III, 22050 Hz, 80 kbps, 立体声, 无 ID3/Xing
BGM_TARGET_RATE = 22050
BGM_TARGET_BITRATE = 80
BGM_TARGET_CHANNELS = 2
BGM_LOCK = threading.Lock()
BGM_INDEX = None
BGM_INDEX_SIG = None


def _find_ffmpeg():
    """定位 ffmpeg (用于把任意 MP3 转码为客户端兼容规格); 可直接在下方常量覆盖。"""
    known = (r"D:\Tools\ytdlp\ffmpeg.exe",
             r"C:\Program Files\ImageMagick-7.1.1-Q16-HDRI\ffmpeg.exe")
    for cand in known:
        if os.path.isfile(cand):
            return cand
    p = shutil.which("ffmpeg")
    if p:
        return p
    import glob as glob_mod
    for pattern in (r"C:\Program Files\ImageMagick-*\ffmpeg.exe",
                    r"D:\*\ffmpeg.exe"):
        hits = sorted(glob_mod.glob(pattern))
        if hits:
            return hits[0]
    return None


FFMPEG = _find_ffmpeg()


def _bgm_dir_sig():
    try:
        return tuple((f, os.path.getmtime(os.path.join(SOUND_DIR, f)), os.path.getsize(os.path.join(SOUND_DIR, f)))
                     for f in sorted(os.listdir(SOUND_DIR))
                     if f.lower().startswith("bgm") and f.lower().endswith(".img"))
    except OSError:
        return ()


def load_bgm_index(force=False):
    """扫描客户端 Sound/Bgm*.img → {'Bgm03/SnowyVillage': 'Bgm03.img'}，按目录签名缓存。
    地图 info.bgm 用的正是 '<img 名去后缀>/<sound 节点名>' 格式。"""
    global BGM_INDEX, BGM_INDEX_SIG
    sig = _bgm_dir_sig()
    with BGM_LOCK:
        if not force and BGM_INDEX is not None and BGM_INDEX_SIG == sig:
            return BGM_INDEX
        idx = {}
        for fname, _, _ in sig:
            fp = os.path.join(SOUND_DIR, fname)
            try:
                root = wzimg.parse_img(open(fp, "rb").read(), IV)
            except Exception as e:
                print("bgm parse err", fname, e)
                continue
            setname = fname[:-4]
            for n in root.children:
                if n.kind == "sound":
                    idx[setname + "/" + n.name] = fname
        BGM_INDEX = idx
        BGM_INDEX_SIG = sig
        return idx


def extract_bgm_mp3(name):
    """从 Sound/BgmXX.img 的 sound 节点提取裸 MP3 字节 (供浏览器试听)。
    WZ Sound_DX8 布局: 0x00 + compressedInt(数据长) + compressedInt(毫秒) +
    header(GUID + wavFormat) + MP3 裸帧。"""
    idx = load_bgm_index()
    fname = idx.get(name)
    if fname is None:
        raise ValueError("未知 BGM: " + str(name))
    with BGM_LOCK:
        root = wzimg.parse_img(open(os.path.join(SOUND_DIR, fname), "rb").read(), IV)
    node_name = name.split("/", 1)[1]
    node = next((c for c in root.children if c.name == node_name and c.kind == "sound"), None)
    if node is None:
        raise ValueError("曲目不存在: " + name)
    d = node.png_raw or b""
    p = 1   # 跳过 0x00

    def cint():
        nonlocal p
        b = d[p]
        p += 1
        if b == 0x80:
            v = struct.unpack_from("<i", d, p)[0]
            p += 4
            return v
        return b - 256 if b > 127 else b

    data_len = cint()
    cint()   # len_ms
    start = -1
    if p + 52 <= len(d) and d[p + 1:p + 35] == BGM_HEADER_GUID:
        wf_len = d[p + 51]
        cand = p + 52 + wf_len
        if cand + data_len <= len(d):
            start = cand
    if start < 0:
        # 少数曲目 (如 BgmGL/Amorianchallenge) 用简化 header, 之后直接是 ID3 标签
        q = d.find(b"ID3", p)
        if q >= 0 and q + data_len <= len(d):
            start = q
    if start < 0:
        raise ValueError("无法解析音频数据: " + name)
    return d[start:start + data_len]


def _wz_cint(v):
    if (v + 127) & 0xFFFFFFFF > 254 or v + 127 < 0:
        return b"\x80" + struct.pack("<i", v)
    return bytes([v & 0xFF])


def _mp3_frame_info(mp3):
    """从首个 MPEG 帧头解析 (ver, layer, br_kbps, sr_hz, channels)。
    ver: 3=MPEG-1, 2=MPEG-2, 0=MPEG-2.5; layer: 3=Layer III。失败返回 None。"""
    q = 0
    if mp3[:3] == b"ID3" and len(mp3) > 10:
        q = 10 + (((mp3[6] & 0x7f) << 21) | ((mp3[7] & 0x7f) << 14) |
                  ((mp3[8] & 0x7f) << 7) | (mp3[9] & 0x7f))
    br_v1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
    br_v2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
    sr_v1 = [44100, 48000, 32000, 0]
    sr_v2 = [22050, 24000, 16000, 0]
    sr_v25 = [11025, 12000, 8000, 0]
    for i in range(q, min(len(mp3) - 4, q + 4096)):
        if mp3[i] == 0xFF and (mp3[i + 1] & 0xE0) == 0xE0:
            ver = (mp3[i + 1] >> 3) & 3
            layer_code = (mp3[i + 1] >> 1) & 3
            if ver == 1 or layer_code != 1:  # 只支持 MPEG-1/2/2.5 Layer III
                return None
            br = (br_v1 if ver == 3 else br_v2)[(mp3[i + 2] >> 4) & 0xF]
            sr = (sr_v1 if ver == 3 else sr_v2 if ver == 2 else sr_v25)[(mp3[i + 2] >> 2) & 3]
            ch = 1 if ((mp3[i + 3] >> 6) & 3) == 3 else 2
            if br and sr:
                return ver, 3, br, sr, ch
            return None
    return None


def _estimate_mp3_ms(mp3):
    """按首个 MPEG 帧的码率估算时长(ms); 失败时按 128kbps 估算。"""
    info = _mp3_frame_info(mp3)
    return int(len(mp3) * 8 / (info[2] if info else 128))


def _build_wav_format(info):
    """按实际 MP3 帧参数构造 30 字节 MPEGLAYER3WAVEFORMAT (与官方 Bgm*.img 一致)。"""
    _, _, br, sr, ch = info
    avg = br * 1000 // 8
    block_size = (avg * 1152 + sr // 2) // sr
    return (struct.pack("<HHIIHHH", 0x0055, ch, sr, avg, 1, 0, 12)
            + struct.pack("<HIHHH", 1, 2, block_size, 1, 0))


def build_sound_dx8(mp3):
    """把裸 MP3 打包成 WZ Sound_DX8 envelope (首字节必须是 0x00，与官方一致)。"""
    info = _mp3_frame_info(mp3)
    wav_fmt = _build_wav_format(info) if info else BGM_WAV_FORMAT
    return (b"\x00" + _wz_cint(len(mp3)) + _wz_cint(_estimate_mp3_ms(mp3))
            + b"\x02" + BGM_HEADER_GUID + BGM_HEADER_TAIL
            + bytes([len(wav_fmt)]) + wav_fmt + mp3)


def _check_sound_dx8(d):
    """严格校验 Sound_DX8 envelope 并返回裸 MP3；用于导入后自校验。"""
    if not d or d[0] != 0:
        raise ValueError("Sound_DX8 首字节不是 0x00")
    p = 1

    def cint():
        nonlocal p
        if p >= len(d):
            raise ValueError("Sound_DX8 头被截断")
        b = d[p]
        p += 1
        if b == 0x80:
            if p + 4 > len(d):
                raise ValueError("Sound_DX8 长度字段被截断")
            v = struct.unpack_from("<i", d, p)[0]
            p += 4
            return v
        return b - 256 if b > 127 else b

    data_len = cint()
    cint()  # len_ms
    expect = b"\x02" + BGM_HEADER_GUID + BGM_HEADER_TAIL
    if d[p:p + len(expect)] != expect:
        raise ValueError("Sound_DX8 GUID 头不匹配")
    wf_len = d[p + len(expect)]
    start = p + len(expect) + 1 + wf_len
    if data_len <= 0 or start + data_len != len(d):
        raise ValueError("Sound_DX8 数据长度不匹配: %d + %d != %d" % (start, data_len, len(d)))
    return d[start:start + data_len]


def _transcode_bgm_mp3(mp3):
    """转码为 v83 客户端兼容的 MP3: MPEG-2 Layer III / 22050Hz / 80kbps / 立体声，
    剥离 ID3 / Xing 标签，使音频帧与 WZ Sound_DX8 内的 WAVEFORMATEX 严格一致。"""
    if not FFMPEG or not os.path.isfile(FFMPEG):
        raise ValueError("未找到 ffmpeg，无法转码 MP3；请在 server.py 顶部设置 FFMPEG 路径")
    import tempfile
    with tempfile.TemporaryDirectory(prefix="bd_bgm_") as td:
        inp = os.path.join(td, "in.mp3")
        outp = os.path.join(td, "out.mp3")
        with open(inp, "wb") as f:
            f.write(mp3)
        cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
               "-i", inp, "-vn", "-acodec", "libmp3lame",
               "-ar", str(BGM_TARGET_RATE), "-ac", str(BGM_TARGET_CHANNELS),
               "-b:a", "%dk" % BGM_TARGET_BITRATE,
               "-write_xing", "0", "-id3v2_version", "0", "-map_metadata", "-1",
               "-f", "mp3", outp]
        rr = subprocess.run(cmd, capture_output=True, text=True)
        if rr.returncode != 0 or not os.path.isfile(outp):
            raise ValueError("MP3 转码失败: " + ((rr.stderr or "").strip()[-300:]
                                            or ("ffmpeg 退出码 %d" % rr.returncode)))
        data = open(outp, "rb").read()
    _check_bgm_mp3(data)
    info = _mp3_frame_info(data)
    if not info or info[0] != 2 or info[2] != BGM_TARGET_BITRATE or info[3] != BGM_TARGET_RATE:
        raise ValueError("转码结果不符合 v83 客户端规格: " + str(info))
    return data


def _bgm_norm(s, limit):
    return regex_mod.sub(r"[^A-Za-z0-9_-]+", "_", str(s or "")).strip("_")[:limit]


def _bgm_track_name(folder, stem):
    """中文/非 ASCII 曲名统一以当前时间戳命名；纯 ASCII 仍用 <文件夹>_<文件名>。
    WZ 曲目名只保留安全 ASCII，避免中文被清洗后全部退化成 Track。"""
    nf = _bgm_norm(folder, 20)
    ns = _bgm_norm(stem, 30)
    non_ascii = any(ord(c) > 0x7F for c in str(folder or "") + str(stem or ""))
    if non_ascii or not (nf or ns):
        stamp = time.strftime("%Y%m%d_%H%M%S") + "_%03d" % (int(time.time() * 1000) % 1000)
        ascii_folder = nf if (nf and not any(ord(c) > 0x7F for c in str(folder or ""))) else ""
        return (ascii_folder + "_" + stamp) if ascii_folder else stamp
    return "_".join(x for x in (nf, ns) if x) or "Track"


def _check_bgm_mp3(mp3):
    if not mp3 or len(mp3) > 15 * 1024 * 1024:
        raise ValueError("MP3 为空或超过 15MB")
    head = mp3[:4096]
    if not (mp3[:3] == b"ID3" or any(
            head[i] == 0xFF and (head[i + 1] & 0xE0) == 0xE0 for i in range(len(head) - 1))):
        raise ValueError("不是有效的 MP3 文件")


def import_custom_bgms(items):
    """批量导入本地 MP3 → Data/Sound/BgmCustom.img (客户端) + Sound.wz XML (服务端)。
    items: [(相对路径, mp3_bytes), ...]；用首级目录名区分不同文件夹, 同名自动加序号不覆盖。"""
    if not items:
        raise ValueError("没有可导入的 MP3")
    if len(items) > 5000:
        raise ValueError("单次最多导入 5000 首")
    if sum(len(m) for _, m in items) > 100 * 1024 * 1024:
        raise ValueError("单次导入总量不能超过 100MB")
    for _, mp3 in items:
        _check_bgm_mp3(mp3)
    items = [(rel, _transcode_bgm_mp3(mp3)) for rel, mp3 in items]
    fp = os.path.join(SOUND_DIR, BGM_CUSTOM_IMG)
    tracks = []
    with BGM_LOCK:
        if os.path.isfile(fp):
            root = wzimg.parse_img(open(fp, "rb").read(), IV)
            bak = fp + ".importbak"
            if not os.path.isfile(bak):
                import shutil
                shutil.copy2(fp, bak)
        else:
            root = wzimg.Node("", "imgroot")
        existing = {c.name for c in root.children if c.kind == "sound"}
        for rel, mp3 in items:
            parts = str(rel or "").replace("\\", "/").split("/")
            folder = parts[0] if len(parts) > 1 else ""
            stem = os.path.splitext(parts[-1])[0]
            base = _bgm_track_name(folder, stem)
            name = base
            k = 2
            while name in existing:
                name = "%s_%d" % (base, k)
                k += 1
            existing.add(name)
            root.children.append(wzimg.Node(name, "sound", png_raw=build_sound_dx8(mp3)))
            tracks.append({"bgm": "BgmCustom/" + name, "folder": folder or "(根目录)",
                           "file": parts[-1], "ms": _estimate_mp3_ms(mp3), "size": len(mp3)})
        for c in root.children:
            if c.kind == "sound":
                _check_sound_dx8(c.png_raw or b"")  # 写入前严格校验 envelope
        data = wzimg.write_img(root, IV)
        tmp = fp + ".tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, fp)
        for c in wzimg.parse_img(open(fp, "rb").read(), IV).children:
            if c.kind == "sound":
                _check_sound_dx8(c.png_raw or b"")  # 落盘后自校验
        xml_el = ET.Element("imgdir", {"name": BGM_CUSTOM_IMG})
        for c in root.children:
            if c.kind == "sound":
                ET.SubElement(xml_el, "sound", {"name": c.name})
        wzimg._indent(xml_el)
        for base_dir in (os.path.join(WZ_XML, "Sound.wz"),
                         os.path.join(WZ_XML, "..", "wz-zh-CN", "Sound.wz")):
            if os.path.isdir(base_dir):
                ET.ElementTree(xml_el).write(os.path.join(base_dir, BGM_CUSTOM_IMG + ".xml"),
                                             encoding="utf-8", xml_declaration=True)
    idx = load_bgm_index(force=True)
    return {"ok": True, "tracks": tracks, "bgms": sorted(idx.keys()),
            "custom": sorted(k for k in idx if k.startswith("BgmCustom/"))}


def import_custom_bgm(filename, mp3):
    r = import_custom_bgms([(filename, mp3)])
    t = r["tracks"][0]
    r.update({"bgm": t["bgm"], "replaced": False})
    return r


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


# ---------------------------------------------------------------- 地图引用精灵集自动导出 (治根)

def _ensure_life_sprites(kind, img_id):
    """导出 Mob/Npc 精灵集; 处理 link 转发图 (本体 img 无画面, info.link 指向另一 id):
    导出被 link 的 img, 键名/PNG 前缀改写为原 id 后别名保存, 前端 SPRITES[kind_img_id] 可直接查到。"""
    name = kind + "_" + img_id
    out_dir = os.path.join(SPRITES, name)
    mf = os.path.join(out_dir, "manifest.json")
    if os.path.isfile(mf):
        try:
            return name, json.loads(open(mf, encoding="utf-8-sig").read())
        except Exception:
            pass
    dn, m = export_img_sprites(kind + "/" + img_id + ".img")
    if any(k.startswith(img_id + "/") for k in m):
        return name, m
    # 本体无画面 → 查 link
    link_id = None
    try:
        r = ET.parse(os.path.join(WZ_XML, kind + ".wz", img_id + ".img.xml")).getroot()
        info = next((c for c in r if c.get("name") == "info"), None)
        if info is not None:
            lk = next((c for c in info if c.get("name") == "link"), None)
            link_id = lk.get("value") if lk is not None else None
    except Exception:
        pass
    if not (link_id and regex_mod.match(r"^\d+$", link_id)):
        return name, m
    ldn, lm = export_img_sprites(kind + "/" + link_id + ".img")
    os.makedirs(out_dir, exist_ok=True)
    for fn in os.listdir(os.path.join(SPRITES, ldn)):
        if fn.endswith(".png"):
            shutil.copyfile(os.path.join(SPRITES, ldn, fn), os.path.join(out_dir, fn))
    am = {}
    for k, rec in lm.items():
        nk = img_id + k[len(link_id):] if k.startswith(link_id + "/") else k
        nr = dict(rec)
        if nr.get("png", "").startswith(link_id + "_"):
            nr["png"] = img_id + nr["png"][len(link_id):]
        am[nk] = nr
    with open(mf, "w", encoding="utf-8") as f:
        json.dump(am, f, ensure_ascii=False)
    return name, am


def ensure_map_sprites(root):
    """根修: 按地图实际引用自动导出全部所需精灵集 (Tile/Back/Mob/Npc)。
    之前 sprites/ 只有一份手工挑选的子集, 未导出的地图 (如 670000200 woodMarble / Amoria 怪)
    在编辑器里 tile 不显示、life 只有占位圆点; 此处缺什么导什么, 任何地图开箱即渲染。
    返回 {精灵集名: manifest} 随 /api/map 下发, 前端首次加载即可合并, 无需二次刷新。"""
    out = {}

    def ensure_set(kind, img_name):
        name = kind + "_" + img_name
        if name in out:
            return
        try:
            dn, m = export_img_sprites(kind + "/" + img_name + ".img")
            out[name] = m
        except Exception:
            pass  # 数据缺失: 前端按占位/不显示处理

    for li in range(8):
        lay = root.get(str(li))
        if lay is None:
            continue
        info = lay.get("info")
        ts = info.get("tS") if info is not None else None
        if ts is not None and ts.value:
            ensure_set("Tile", ts.value)
    sec = root.get("back")
    if sec is not None:
        for e in sec.children:
            b = e.get("bS")
            if b is not None and b.value:
                ensure_set("Back", b.value)
    sec = root.get("life")
    if sec is not None:
        for e in sec.children:
            t = e.get("type")
            mid_ = e.get("id")
            if t is None or mid_ is None or not str(mid_.value or "").isdigit():
                continue
            kind = "Npc" if t.value == "n" else "Mob"
            try:
                name, m = _ensure_life_sprites(kind, mid_.value)
                out[name] = m
            except Exception:
                pass
    return out


# ---------------------------------------------------------------- 小地图 / 大地图 canvas

def export_img_canvas_cache(rel, sub):
    """用 wzcli exportpng 把指定 img 的全部 canvas 导出到 mapcanvases/<sub>/ 缓存。
    按源 img 的 mtime_ns/size 作签名, 未变动直接复用; 返回 manifest {路径: {png, origin, z}}。"""
    src = img_abs_path(rel)
    if src is None:
        raise FileNotFoundError(rel)
    st = os.stat(src)
    sig = "%d|%d" % (st.st_mtime_ns, st.st_size)
    out = os.path.join(MAPCANVAS, *sub.split("/"))
    mf = os.path.join(out, "manifest.json")
    sigp = os.path.join(out, ".sig")
    if os.path.isfile(mf) and os.path.isfile(sigp):
        try:
            if open(sigp, encoding="utf-8").read() == sig:
                return json.loads(open(mf, encoding="utf-8-sig").read())
        except Exception:
            pass
    os.makedirs(out, exist_ok=True)
    r = subprocess.run([os.path.join(WZCLI_DIR, "wzcli.exe"), "exportpng", src, out],
                       capture_output=True, text=True, cwd=WZCLI_DIR)
    if not os.path.isfile(mf):
        raise RuntimeError("exportpng failed: " + (r.stdout or "") + (r.stderr or "")[-300:])
    with open(sigp, "w", encoding="utf-8") as f:
        f.write(sig)
    return json.loads(open(mf, encoding="utf-8-sig").read())


def _canvas_rec(manifest, key, url_prefix):
    """manifest 条目 → 带绝对 URL 与像素尺寸的画布描述"""
    rec = manifest.get(key)
    if not rec:
        return None
    from PIL import Image
    fn = rec["png"]
    fp = os.path.join(MAPCANVAS, url_prefix[len("/mapcanvases/"):].replace("/", os.sep), fn)
    w = h = 0
    if os.path.isfile(fp):
        with Image.open(fp) as im:
            w, h = im.size
    return {"url": url_prefix + "/" + fn, "w": w, "h": h,
            "origin": rec.get("origin"), "z": rec.get("z", 0)}


def _helper_markers():
    """MapHelper.img 的 mapMark / minimap 角色点 / worldMap 当前位置点"""
    try:
        m = export_img_canvas_cache("MapHelper.img", "maphelper")
    except Exception:
        return {"mark": {}, "minimap": {}, "curPos": {}}
    pre = "/mapcanvases/maphelper"
    urls = {k: (r or {}).get("url") for k, r in ((k, _canvas_rec(m, k, pre)) for k in m)}

    def pick(prefix):
        return {k[len(prefix):]: u for k, u in urls.items() if k.startswith(prefix) and u}

    return {
        "mark": pick("MapHelper/mark/"),
        "minimap": pick("MapHelper/minimap/"),
        "curPos": pick("MapHelper/worldMap/curPos/"),
    }


def minimap_info(mid):
    """读取一张地图的 miniMap 节点并导出其 canvas PNG, 供小地图画布绘制。"""
    if not regex_mod.match(r"^\d{9}$", mid or ""):
        raise ValueError("非法地图 id: " + str(mid))
    root = wzimg.parse_img(open(map_img_path(mid), "rb").read(), IV)
    mm = root.get("miniMap")
    info = root.get("info")

    def child_int(node, name, default=None):
        c = node.get(name) if node else None
        return int(c.value) if c is not None and c.value is not None else default

    def child_str(node, name, default=""):
        c = node.get(name) if node else None
        return str(c.value) if c is not None and c.value is not None else default

    mag = child_int(mm, "mag", 4)
    rel = "Map/Map" + mid[0] + "/" + mid + ".img"
    m = export_img_canvas_cache(rel, "minimap/" + mid)
    canvas = _canvas_rec(m, mid + "/miniMap/canvas", "/mapcanvases/minimap/" + mid)
    return {
        "map": mid,
        "canvas": canvas,
        "width": child_int(mm, "width", 0),
        "height": child_int(mm, "height", 0),
        "centerX": child_int(mm, "centerX", 0),
        "centerY": child_int(mm, "centerY", 0),
        "mag": mag,
        "scale": 1.0 / (1 << mag) if mag is not None else 1.0 / 16,
        "mapMark": child_str(info, "mapMark"),
        "hideMinimap": child_int(info, "hideMinimap", 0),
        "markers": _helper_markers(),
        "vr": {
            "left": child_int(info, "VRLeft", 0),
            "top": child_int(info, "VRTop", 0),
            "right": child_int(info, "VRRight", 0),
            "bottom": child_int(info, "VRBottom", 0),
        },
    }


def _xml_child(el, name):
    return next((c for c in el if c.get("name") == name), None)


def _xml_int(el, name, default=0):
    c = _xml_child(el, name)
    return int(c.get("value", default)) if c is not None and c.get("value") not in (None, "") else default


def _xml_str(el, name, default=""):
    c = _xml_child(el, name)
    return c.get("value", default) if c is not None else default


def _xml_vec(el, name):
    c = _xml_child(el, name)
    return [int(c.get("x", 0)), int(c.get("y", 0))] if c is not None else [0, 0]


def worldmap_names():
    base = os.path.join(WZ_XML, "Map.wz", "WorldMap")
    if not os.path.isdir(base):
        return []
    return sorted(f[:-8] for f in os.listdir(base) if f.endswith(".img.xml"))


# ---------------------------------------------------------------- 自定义大地图 (编辑模式)

WORLDMAPS_DIR = os.path.join(HERE, "worldmaps")          # 自定义区域: <名>.json + <名>_base.png
WM_NAME_RE = r"^[A-Za-z][A-Za-z0-9_]{0,31}$"


def all_worldmap_names():
    """官方 XML 区域 + 自定义区域 (自定义排在前, 便于选择器置顶)"""
    return sorted(set(custom_worldmap_names())) + worldmap_names()


def custom_worldmap_names():
    if not os.path.isdir(WORLDMAPS_DIR):
        return []
    out = []
    for f in os.listdir(WORLDMAPS_DIR):
        if f.endswith(".json") and regex_mod.match(WM_NAME_RE, f[:-5]):
            out.append(f[:-5])
    return sorted(set(out))


def _wm_spot_ok(s):
    return (isinstance(s, dict) and isinstance(s.get("spot"), list) and len(s["spot"]) == 2
            and all(isinstance(v, (int, float)) for v in s["spot"])
            and isinstance(s.get("maps", []), list))


def _wm_link_ok(l):
    return (isinstance(l, dict) and isinstance(l.get("pos"), list) and len(l["pos"]) == 2
            and all(isinstance(v, (int, float)) for v in l["pos"])
            and regex_mod.match(r"^WorldMap\d{0,3}$|^[A-Za-z][A-Za-z0-9_]{0,31}$", str(l.get("linkMap", ""))))


def custom_worldmap_region(name):
    """自定义区域 JSON → 与 worldmap_region 同构的 region; 不存在返回 None"""
    if not regex_mod.match(WM_NAME_RE, name or ""):
        return None
    p = os.path.join(WORLDMAPS_DIR, name + ".json")
    if not os.path.isfile(p):
        return None
    try:
        d = json.loads(open(p, encoding="utf-8").read())
    except Exception:
        return None
    base = d.get("base") if isinstance(d.get("base"), dict) else {}
    spots = [s for s in d.get("spots", []) if _wm_spot_ok(s)]
    links = [l for l in d.get("links", []) if _wm_link_ok(l)]
    burl = base.get("url")
    return {
        "name": name,
        "parentMap": d.get("parentMap", "WorldMap"),
        "base": {"url": burl, "w": int(base.get("w", 0)), "h": int(base.get("h", 0)),
                 "origin": [int(base.get("origin", [0, 0])[0]), int(base.get("origin", [0, 0])[1])]} if burl else None,
        "spots": spots,
        "links": links,
        "custom": True,
    }


def worldmap_region(name):
    """解析 WorldMap/WorldMapNNN.img.xml 并导出底图/路径/跳转图标, 供大地图画布绘制。
    存在同名自定义区域 (worldmaps/<名>.json) 时优先返回自定义版。"""
    if not regex_mod.match(r"^(WorldMap\d{0,3}|[A-Za-z][A-Za-z0-9_]{0,31})$", name or ""):
        raise ValueError("非法大地图区域: " + str(name))
    custom = custom_worldmap_region(name)
    if custom is not None:
        return custom
    xmlp = os.path.join(WZ_XML, "Map.wz", "WorldMap", name + ".img.xml")
    if not os.path.isfile(xmlp):
        raise FileNotFoundError(name)
    root = ET.parse(xmlp).getroot()
    pre = "/mapcanvases/worldmap/" + name
    m = export_img_canvas_cache("WorldMap/" + name + ".img", "worldmap/" + name)

    def canvas_of(el, path):
        if el is None:
            return None
        rec = _canvas_rec(m, name + "/" + path, pre)
        if rec:
            v = _xml_child(el, "origin")
            if v is not None and rec["origin"] is None:
                rec["origin"] = [int(v.get("x", 0)), int(v.get("y", 0))]
        return rec

    base_img = _xml_child(root, "BaseImg")
    base = canvas_of(base_img, "BaseImg/0")
    spots, links = [], []
    ml = _xml_child(root, "MapList")
    if ml is not None:
        for c in ml:
            if c.tag != "imgdir" or not c.get("name", "").isdigit():
                continue
            nos = _xml_child(c, "mapNo")
            maps = [int(x.get("value")) for x in nos if x.tag == "int"] if nos is not None else []
            spots.append({
                "id": int(c.get("name")),
                "spot": _xml_vec(c, "spot"),
                "type": _xml_int(c, "type", 0),
                "title": _xml_str(c, "title"),
                "maps": maps,
                "path": canvas_of(c, "MapList/%s/path" % c.get("name")),
            })
    mlinks = _xml_child(root, "MapLink")
    if mlinks is not None:
        for c in mlinks:
            if c.tag != "imgdir" or not c.get("name", "").isdigit():
                continue
            lk = _xml_child(c, "link")
            if lk is None:
                continue
            links.append({
                "id": int(c.get("name")),
                "linkMap": _xml_str(lk, "linkMap"),
                "toolTip": _xml_str(c, "toolTip"),
                "img": canvas_of(lk, "MapLink/%s/link/linkImg" % c.get("name")),
                "spot": _xml_vec(lk, "spot"),
            })
    return {
        "name": name,
        "parentMap": _xml_str(_xml_child(root, "info"), "parentMap"),
        "base": base,
        "spots": spots,
        "links": links,
    }


def worldmap_find_map(mid):
    """在全部 WorldMap*.img.xml 与自定义区域中查找某个地图编号所属的区域与点位。"""
    if not regex_mod.match(r"^\d{9}$", mid or ""):
        raise ValueError("非法地图 id: " + str(mid))
    for name in custom_worldmap_names():
        reg = custom_worldmap_region(name)
        for s in reg["spots"]:
            if str(mid) in [str(m) for m in s.get("maps", [])]:
                return {"region": name, "spot": int(s.get("id", 0)),
                        "spotVec": s["spot"], "type": int(s.get("type", 0)),
                        "title": s.get("title", "")}
    base = os.path.join(WZ_XML, "Map.wz", "WorldMap")
    for name in worldmap_names():
        try:
            root = ET.parse(os.path.join(base, name + ".img.xml")).getroot()
        except Exception:
            continue
        ml = _xml_child(root, "MapList")
        if ml is None:
            continue
        for c in ml:
            nos = _xml_child(c, "mapNo")
            if nos is None:
                continue
            for x in nos:
                if x.tag == "int" and x.get("value") == str(mid):
                    return {"region": name, "spot": int(c.get("name")),
                            "spotVec": _xml_vec(c, "spot"),
                            "type": _xml_int(c, "type", 0),
                            "title": _xml_str(c, "title")}
    return None


def img_abs_path(rel):
    """rel → 客户端散装 img 绝对路径; 不存在返回 None。Map.wz 下的 (Obj/Back/Tile/Map)
    在 Data\\Map\\, 其余 (Mob/Npc/…) 在 Data\\ 直属。"""
    first = os.path.splitext(rel.split("/")[0])[0]
    sub = "Map" if first in ("Obj", "Back", "Tile", "Map", "WorldMap", "MapHelper", "Effect", "Physics") else ""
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
    sprites = ensure_map_sprites(root)   # 治根: 地图引用的 Tile/Back/Mob/Npc 精灵集缺什么导什么
    return {"layers": layers, "sections": sections, "sprites": sprites}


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


def apply_map_info_edits(root, info_json):
    """同步地图 info.bgm 到客户端 img (其它 info 字段不动, 兼容旧草稿不含 info 的情况)。
    写回后 sync_xml_from_img 会以客户端 img 为准同步服务端 wz/ 与 wz-zh-CN/ 两份 XML。"""
    if not info_json:
        return
    bgm = None
    for c in info_json.get("children", []):
        if c.get("name") == "bgm":
            bgm = str(c.get("value") or "")
            break
    if bgm is None:
        return
    idx = load_bgm_index()
    if bgm and idx and bgm not in idx:
        raise ValueError("BGM 曲目不存在: " + bgm)
    info = root.get("info")
    if info is None:
        if bgm:
            root.children.append(wzimg.Node("info", "sub", children=[wzimg.Node("bgm", "string", bgm)]))
        return
    node = info.get("bgm")
    if node is not None:
        node.kind = "string"
        node.value = bgm
    elif bgm:
        info.children.append(wzimg.Node("bgm", "string", bgm))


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
    bgm = next((c.get("value", "") for c in ((j.get("info") or {}).get("children") or [])
                if c.get("name") == "bgm"), "")
    return {"file": name, "map": j.get("map", "?"), "ts": j.get("ts", os.path.getmtime(fp)),
            "size": os.path.getsize(fp), "note": j.get("note", ""), "objs": objs, "tiles": tiles, "bgm": bgm}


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
        try:
            self.wfile.write(body)
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            return  # 客户端主动断开, 由 do_GET/do_POST 静默收尾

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
            elif u in ("/webmap.js", "/maps.js", "/maps.html") and ".." not in u:
                fp = os.path.join(HERE, u.lstrip("/"))
                ctype = "text/html; charset=utf-8" if u.endswith(".html") else "application/javascript; charset=utf-8"
                if os.path.isfile(fp):
                    self._send(200, ctype, open(fp, "rb").read())
                else:
                    self._send(404, "text/plain", b"not found")
            elif u.startswith("/mapcanvases/") and ".." not in u:
                fp = os.path.join(MAPCANVAS, u[len("/mapcanvases/"):].replace("/", os.sep))
                if os.path.isfile(fp):
                    self._send(200, "image/png", open(fp, "rb").read(), cache="3600")
                else:
                    self._send(404, "text/plain", b"no canvas png")
            elif u.startswith("/worldmaps/") and ".." not in u:
                fp = os.path.join(WORLDMAPS_DIR, u[len("/worldmaps/"):].replace("/", os.sep))
                if os.path.isfile(fp) and fp.lower().endswith((".png", ".json")):
                    ctype = "image/png" if fp.lower().endswith(".png") else "application/json; charset=utf-8"
                    self._send(200, ctype, open(fp, "rb").read(), cache="3600")
                else:
                    self._send(404, "text/plain", b"no worldmap file")
            elif u == "/api/minimap":
                qs = parse_qs(urlparse(self.path).query)
                mid = qs.get("map", [EDITABLE_MAP])[0]
                try:
                    self._send(200, "application/json",
                               json.dumps(minimap_info(mid), ensure_ascii=False).encode())
                except Exception as e:
                    self._send(500, "text/plain", ("minimap failed: " + str(e)).encode())
            elif u == "/api/worldmap":
                qs = parse_qs(urlparse(self.path).query)
                region = qs.get("region", [""])[0]
                mid = qs.get("map", [""])[0]
                try:
                    if mid and not region:
                        hit = worldmap_find_map(mid)
                        region = hit["region"] if hit else "WorldMap"
                        data = {"regions": all_worldmap_names(), "found": hit,
                                "region": worldmap_region(region)}
                    elif region:
                        data = {"regions": all_worldmap_names(), "found": None,
                                "region": worldmap_region(region)}
                    else:
                        data = {"regions": all_worldmap_names(), "found": None, "region": None}
                    self._send(200, "application/json",
                               json.dumps(data, ensure_ascii=False).encode())
                except Exception as e:
                    self._send(500, "text/plain", ("worldmap failed: " + str(e)).encode())
            elif u == "/api/worldmap/find":
                qs = parse_qs(urlparse(self.path).query)
                mid = qs.get("map", [""])[0]
                try:
                    self._send(200, "application/json",
                               json.dumps(worldmap_find_map(mid), ensure_ascii=False).encode())
                except Exception as e:
                    self._send(500, "text/plain", ("worldmap find failed: " + str(e)).encode())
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
                self._send(200, "application/json", get_manifests_body())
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
            elif u == "/api/bgms":
                idx = load_bgm_index()
                self._send(200, "application/json", json.dumps({
                    "bgms": sorted(idx.keys()),
                    "custom": sorted(k for k in idx if k.startswith("BgmCustom/"))}).encode())
            elif u == "/api/bgm/audio":
                qs = parse_qs(urlparse(self.path).query)
                name = qs.get("name", [""])[0]
                if not regex_mod.match(r"^[A-Za-z0-9_\-]+/[A-Za-z0-9_\-]+$", name):
                    self._send(400, "text/plain", b"bad bgm name"); return
                try:
                    mp3 = extract_bgm_mp3(name)
                except Exception as e:
                    self._send(404, "text/plain", str(e).encode()); return
                total = len(mp3)
                rng = self.headers.get("Range")
                if rng:
                    mm = regex_mod.match(r"bytes=(\d*)-(\d*)", rng)
                    if mm:
                        s = int(mm.group(1) or 0)
                        e = min(total - 1, int(mm.group(2)) if mm.group(2) else total - 1)
                        if 0 <= s <= e < total:
                            chunk = mp3[s:e + 1]
                            self.send_response(206)
                            self.send_header("Content-Type", "audio/mpeg")
                            self.send_header("Content-Length", str(len(chunk)))
                            self.send_header("Content-Range", "bytes %d-%d/%d" % (s, e, total))
                            self.send_header("Accept-Ranges", "bytes")
                            self.send_header("Cache-Control", "public, max-age=3600")
                            self.end_headers()
                            self.wfile.write(chunk)
                            return
                self.send_response(200)
                self.send_header("Content-Type", "audio/mpeg")
                self.send_header("Content-Length", str(total))
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Cache-Control", "public, max-age=3600")
                self.end_headers()
                self.wfile.write(mp3)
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
            if _is_client_abort(e):
                return
            import traceback
            traceback.print_exc()
            try:
                self._send(500, "text/plain", str(e).encode())
            except Exception:
                pass

    def do_POST(self):
        u = urlparse(self.path).path
        try:
            ln = int(self.headers.get("Content-Length", 0))
            body = json.loads(self.rfile.read(ln))
            if u == "/api/bgm/import":
                import base64 as b64mod
                try:
                    if isinstance(body.get("files"), list):
                        items = [(str(it.get("path") or it.get("filename") or ""),
                                  b64mod.b64decode(it.get("data", ""), validate=True))
                                 for it in body["files"]]
                    else:
                        items = [(str(body.get("filename", "")),
                                  b64mod.b64decode(body.get("data", ""), validate=True))]
                    r = import_custom_bgms(items)
                except Exception as e:
                    self._send(400, "application/json", json.dumps(
                        {"ok": False, "error": str(e) or "MP3 数据无效"}, ensure_ascii=False).encode()); return
                self._send(200, "application/json", json.dumps(r, ensure_ascii=False).encode())
            elif u == "/api/custom/upload":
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
                           "layers": body.get("layers", []), "sections": body.get("sections", {}),
                           "info": body.get("info")}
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
                    apply_map_info_edits(root, body.get("info"))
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
                    apply_map_info_edits(root, body.get("info"))
                    data = wzimg.write_img(root, IV)
                    open(cli_img, "wb").write(data)
                    wzimg.parse_img(open(cli_img, "rb").read(), IV)  # 自校验
                    sync_xml_from_img(mid)
                self._send(200, "application/json", json.dumps(
                    {"ok": True, "size": len(data)}).encode())
            elif u == "/api/minimap/regen":
                # 前端渲染整图场景缩略图并算好 miniMap 参数 → 这里写回 .img 双端同步
                mid = str(body.get("map", EDITABLE_MAP))
                if not is_editable(mid):
                    self._send(403, "application/json", json.dumps(
                        {"ok": False, "error": "只读地图: 仅自制图清单内的地图可生成小地图"}).encode()); return
                import base64 as b64mod, io
                from PIL import Image as PILImage
                try:
                    raw = b64mod.b64decode(body.get("png", ""), validate=True)
                    with PILImage.open(io.BytesIO(raw)) as _im:
                        _im.load()
                        png_w, png_h = _im.size
                except Exception as e:
                    self._send(400, "application/json", json.dumps(
                        {"ok": False, "error": "PNG 数据无效: " + str(e)}).encode()); return
                ints = {}
                for k in ("width", "height", "centerX", "centerY", "mag"):
                    v = body.get(k)
                    if isinstance(v, (int, float)) and not isinstance(v, bool):
                        ints[k] = int(v)
                if not (0 <= ints.get("mag", 0) <= 7) or png_w <= 0 or png_h <= 0:
                    self._send(400, "application/json", json.dumps(
                        {"ok": False, "error": "miniMap 参数非法"}).encode()); return
                ok_msg = None
                import shutil as _shutil
                with SAVE_LOCK:
                    cli_img = map_img_path(mid)
                    bak = cli_img + ".webbak"
                    if not os.path.exists(bak):
                        _shutil.copy2(cli_img, bak)
                    root = wzimg.parse_img(open(cli_img, "rb").read(), IV)
                    mm = root.get("miniMap")
                    if mm is None or mm.kind != "sub":
                        mm = wzimg.Node("miniMap", "sub", children=[])
                        root.children.append(mm)
                    # canvas 占位 (旧 canvas 保留, 稍后由 wzcli addcanvas 原子替换像素)
                    if mm.get("canvas") is None or mm.get("canvas").kind != "canvas":
                        mm.children.append(wzimg.Node("canvas", "canvas", png_raw=b""))
                    for k, v in ints.items():
                        n = mm.get(k)
                        if n is None:
                            mm.children.append(wzimg.Node(k, "int", v))
                        else:
                            n.kind = "int"; n.value = v
                    data = wzimg.write_img(root, IV)
                    open(cli_img, "wb").write(data)
                    os.makedirs(MAPCANVAS, exist_ok=True)
                    png_tmp = os.path.join(MAPCANVAS, "regen_%s.png" % mid)
                    open(png_tmp, "wb").write(raw)
                    r = subprocess.run(
                        [os.path.join(WZCLI_DIR, "wzcli.exe"), "addcanvas", cli_img, "miniMap", "canvas", png_tmp],
                        capture_output=True, text=True, cwd=WZCLI_DIR)
                    wz_ok = r.returncode == 0 and os.path.isfile(cli_img)
                    if wz_ok:
                        wzimg.parse_img(open(cli_img, "rb").read(), IV)  # 自校验
                        sync_xml_from_img(mid)
                    else:
                        _shutil.copy2(bak, cli_img)  # wzcli 失败回滚到写入前
                        wzimg.parse_img(open(cli_img, "rb").read(), IV)
                    try:
                        os.remove(png_tmp)
                    except OSError:
                        pass
                    ok_msg = {"ok": wz_ok, "canvas": [png_w, png_h],
                              "size": os.path.getsize(cli_img),
                              "error": None if wz_ok else ("addcanvas 失败: " + (r.stdout or "") + (r.stderr or "")[-200:])}
                self._send(200 if ok_msg["ok"] else 500, "application/json",
                           json.dumps(ok_msg, ensure_ascii=False).encode())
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
            elif u == "/api/worldmap/save":
                # 自定义大地图保存 (worldmaps/<名>.json)。同名官方区域会被它优先遮蔽, 前端有确认提示。
                name = str(body.get("name", ""))
                if not regex_mod.match(WM_NAME_RE, name):
                    self._send(400, "application/json", json.dumps(
                        {"ok": False, "error": "区域名非法: 字母开头, 仅字母/数字/下划线, ≤32 字符"}).encode()); return
                reg = body.get("region")
                if not isinstance(reg, dict):
                    self._send(400, "application/json", json.dumps({"ok": False, "error": "缺少 region"}).encode()); return
                base = reg.get("base") if isinstance(reg.get("base"), dict) else {}
                burl = str(base.get("url", ""))
                if burl and not regex_mod.match(r"^/worldmaps/[A-Za-z0-9_]+_base\.png$", burl):
                    self._send(400, "application/json", json.dumps({"ok": False, "error": "底图 url 非法"}).encode()); return
                spots = [s for s in reg.get("spots", []) if _wm_spot_ok(s)]
                links = [l for l in reg.get("links", []) if _wm_link_ok(l)]
                payload = {
                    "parentMap": str(reg.get("parentMap", "WorldMap"))[:32],
                    "base": {"url": burl,
                             "w": int(base.get("w", 0) or 0), "h": int(base.get("h", 0) or 0),
                             "origin": [int(base.get("origin", [0, 0])[0] or 0), int(base.get("origin", [0, 0])[1] or 0)]} if burl else None,
                    "spots": [{"id": int(s.get("id", i)), "spot": [int(s["spot"][0]), int(s["spot"][1])],
                               "type": int(s.get("type", 0) or 0), "title": str(s.get("title", ""))[:64],
                               "maps": [int(m) for m in s.get("maps", [])]}
                              for i, s in enumerate(spots)],
                    "links": [{"id": int(l.get("id", i)), "pos": [int(l["pos"][0]), int(l["pos"][1])],
                               "linkMap": str(l.get("linkMap", "WorldMap")), "toolTip": str(l.get("toolTip", ""))[:64]}
                              for i, l in enumerate(links)],
                }
                os.makedirs(WORLDMAPS_DIR, exist_ok=True)
                tmp = os.path.join(WORLDMAPS_DIR, "_" + name + ".tmp")
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump(payload, f, ensure_ascii=False)
                os.replace(tmp, os.path.join(WORLDMAPS_DIR, name + ".json"))
                self._send(200, "application/json", json.dumps({"ok": True, "file": name + ".json"}).encode())
            elif u == "/api/worldmap/upload":
                # 上传自定义底图 PNG (base64), 存 worldmaps/<名>_base.png
                import base64 as b64mod, io
                from PIL import Image as PILImage
                name = str(body.get("name", ""))
                if not regex_mod.match(WM_NAME_RE, name):
                    self._send(400, "application/json", json.dumps({"ok": False, "error": "区域名非法"}).encode()); return
                try:
                    raw = b64mod.b64decode(body.get("data", ""), validate=True)
                    with PILImage.open(io.BytesIO(raw)) as im:
                        im.load()
                        w, h = im.size
                        im = im.convert("RGBA")
                except Exception as e:
                    self._send(400, "application/json", json.dumps({"ok": False, "error": "PNG 数据无效: " + str(e)}).encode()); return
                if w <= 0 or h <= 0 or w > 8192 or h > 8192 or len(raw) > 16 * 1024 * 1024:
                    self._send(400, "application/json", json.dumps({"ok": False, "error": "底图尺寸/大小超限"}).encode()); return
                os.makedirs(WORLDMAPS_DIR, exist_ok=True)
                fp = os.path.join(WORLDMAPS_DIR, name + "_base.png")
                open(fp, "wb").write(raw)
                self._send(200, "application/json", json.dumps(
                    {"ok": True, "url": "/worldmaps/" + name + "_base.png", "w": w, "h": h}).encode())
            elif u == "/api/worldmap/delete":
                name = str(body.get("name", ""))
                if not regex_mod.match(WM_NAME_RE, name):
                    self._send(400, "application/json", json.dumps({"ok": False, "error": "区域名非法"}).encode()); return
                removed = []
                for fn in (name + ".json", name + "_base.png"):
                    fp = os.path.join(WORLDMAPS_DIR, fn)
                    if os.path.isfile(fp):
                        os.remove(fp)
                        removed.append(fn)
                self._send(200, "application/json", json.dumps({"ok": True, "removed": removed}).encode())
            else:
                self._send(404, "text/plain", b"not found")
        except Exception as e:
            if _is_client_abort(e):
                return
            import traceback
            traceback.print_exc()
            try:
                self._send(500, "text/plain", (str(e) + "\n" + traceback.format_exc()).encode())
            except Exception:
                pass


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8085
    print(f"地图编辑器后端: http://127.0.0.1:{port}  (可编辑 {len(load_editable_maps())} 张自制图, 清单 {os.path.normpath(CUSTOM_MAPS_FILE)})")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
