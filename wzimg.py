# -*- coding: utf-8 -*-
"""
wzimg.py - MapleStory loose .img (WZ image blob) codec, Python port of MapleLib
(WzBinaryReader/WzBinaryWriter/WzMutableKey), targeting the BeiDou v83 client
folder-WZ layout (Data/**/*.img).

Format (loose img file == image data blob):
    [0x73]["Property" enc-str][u16 0][compressedInt count][entries...]
entry = [name enc-str via marker 0x00/0x01... wait: names use 0x73/0x1B? -> names
         are written with WriteStringValue(name, 0x00, 0x01) per MapleLib master]
    Actually two marker pairs exist:
      - names & header strings ("Property","Shape2D#Vector2D","UOL","Canvas"):
        inline marker 0x73 (image header byte without offset) / cached 0x1B
      - value strings (WzStringProperty value, UOL value): inline 0x00 / cached 0x01
    Both share ONE string cache; cached form = marker + int32 absolute offset.
String content = [sbyte len | int32 len][bytes]; len<0 -> ASCII(-len), len>0 ->
UTF16(len chars); 0x80 -> int32 ASCII; 0x7F -> int32 UTF16.
Encryption: keystream = AES-256-ECB chain, block0 = E(IV*4), bN = E(bN-1);
ascii byte[i] ^= key[i] ^ (0xAA+i); utf16 char[i] ^= key16[i] ^ (0xAAAA+i);
keystream index restarts at 0 for every string.

Node types: 0x00 null; 0x02/0x0B short; 0x03/0x13 compressedInt; 0x14 long;
0x04 float(0x00 => 0.0 / 0x80 + f32); 0x05 double; 0x08 string; 0x09 extended
(0x09 + int32 len + value, len == value bytes - 4):
    "Property"          -> sub: [u16 0][count][entries]
    "Shape2D#Vector2D"  -> vector: compressedInt X, Y
    "Shape2D#Convex2D"  -> convex
    "Canvas"            -> [u8 0][u8 flag][...png/children]
    "Sound_DX8"         -> sound
    "UOL"               -> [u8 0][u8 0|1][string value]
"""
import io
import struct
import sys
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape, quoteattr

from Crypto.Cipher import AES

# ---------------------------------------------------------------- constants

USERKEY_TABLE = bytes([
    0x13, 0x00, 0x00, 0x00, 0x52, 0x00, 0x00, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x5B, 0x00, 0x00, 0x00,
    0x08, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x60, 0x00, 0x00, 0x00,
    0x06, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x43, 0x00, 0x00, 0x00, 0x0F, 0x00, 0x00, 0x00,
    0xB4, 0x00, 0x00, 0x00, 0x4B, 0x00, 0x00, 0x00, 0x35, 0x00, 0x00, 0x00, 0x05, 0x00, 0x00, 0x00,
    0x1B, 0x00, 0x00, 0x00, 0x0A, 0x00, 0x00, 0x00, 0x5F, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00,
    0x0F, 0x00, 0x00, 0x00, 0x50, 0x00, 0x00, 0x00, 0x0C, 0x00, 0x00, 0x00, 0x1B, 0x00, 0x00, 0x00,
    0x33, 0x00, 0x00, 0x00, 0x55, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00,
    0x52, 0x00, 0x00, 0x00, 0xDE, 0x00, 0x00, 0x00, 0xC7, 0x00, 0x00, 0x00, 0x1E, 0x00, 0x00, 0x00,
])

IV_GMS = bytes([0x4D, 0x23, 0xC7, 0x2B])
IV_MSEA = bytes([0xB9, 0x7D, 0x63, 0xE9])
IV_CLASSIC = bytes([0x00, 0x00, 0x00, 0x00])


def _trimmed_userkey():
    # MapleCryptoConstants.GetTrimmedUserKey: pick 8 bytes at stride 16 -> AES-256 key
    key = bytearray(32)
    for i, src in enumerate(range(0, 128, 16)):
        key[i * 4] = USERKEY_TABLE[src]
    return bytes(key)


_AES_KEY = _trimmed_userkey()

_KEY_CACHE = {}


def get_keystream(iv, size):
    """AES-256-ECB chained keystream (16-byte block chain), identical to
    WzMutableKey.EnsureKeySize: b0 = E(IV*4), bN = E(bN-1)."""
    if iv == IV_CLASSIC or int.from_bytes(iv, "little") == 0:
        return bytearray(size)
    nb = (size + 15) // 16
    stream = bytearray(nb * 16)
    ecb = AES.new(_AES_KEY, AES.MODE_ECB)
    block = iv * 4  # 16 bytes
    for i in range(nb):
        block = ecb.encrypt(block)
        stream[i * 16:(i + 1) * 16] = block
    return stream


# ---------------------------------------------------------------- node model

class Node:
    """WZ property node. kind in null|short|int|float|double|string|sub|vector|uol|canvas|convex|sound"""
    __slots__ = ("name", "kind", "value", "children", "png_raw", "rng")

    def __init__(self, name="", kind="null", value=None, children=None, png_raw=None, rng=None):
        self.name = name
        self.kind = kind
        self.value = value
        self.children = children if children is not None else []
        self.png_raw = png_raw  # bytes after the "Canvas" header flag byte (raw PNG blob)
        self.rng = rng  # (len_field, content_start, content_end) for extended nodes

    def get(self, path):
        cur = self
        for part in path.split("/"):
            nxt = None
            for ch in cur.children:
                if ch.name == part:
                    nxt = ch
                    break
            if nxt is None:
                return None
            cur = nxt
        return cur

    def __repr__(self):
        if self.kind == "sub":
            return f"sub({self.name!r}, {len(self.children)} children)"
        return f"{self.kind}({self.name!r}={self.value!r})"


# ---------------------------------------------------------------- reader

class WzParseError(Exception):
    pass


class Reader:
    def __init__(self, data, iv):
        self.data = data
        self.pos = 0
        self.keys = None  # lazily sized keystream (bytearray)

    def ensure_keys(self, size):
        if self.keys is None or len(self.keys) < size:
            # grow in 4096 batches like MapleLib
            blocks = (size + 4095) // 4096
            target = blocks * 4096
            if self.keys is None:
                self.keys = get_keystream(IV_ACTIVE, target)
            elif len(self.keys) < target:
                more = get_keystream(IV_ACTIVE, target)
                self.keys = more  # regenerating whole stream is fine (deterministic)
        return self.keys

    def read(self, n):
        if self.pos + n > len(self.data):
            raise WzParseError(f"EOF at {self.pos} (+{n})")
        b = self.data[self.pos:self.pos + n]
        self.pos += n
        return b

    def u8(self):
        return self.read(1)[0]

    def i8(self):
        v = struct.unpack_from("<b", self.read(1))[0]
        return v

    def u16(self):
        return struct.unpack("<H", self.read(2))[0]

    def i16(self):
        return struct.unpack("<h", self.read(2))[0]

    def i32(self):
        return struct.unpack("<i", self.read(4))[0]

    def u32(self):
        return struct.unpack("<I", self.read(4))[0]

    def f32(self):
        return struct.unpack("<f", self.read(4))[0]

    def f64(self):
        return struct.unpack("<d", self.read(8))[0]

    def read_str(self):
        b = self.i8()
        if b == 0:
            return ""
        unicode_ = b > 0
        if b == 0x7F:
            length = self.i32()
        elif b == -0x80:
            length = self.i32()
            unicode_ = False
        else:
            length = b if b > 0 else -b
        if length < 0 or length > 10_000_000:
            raise WzParseError(f"crazy string length {length} at {self.pos}")
        raw = self.read(length * (2 if unicode_ else 1))
        if unicode_:
            chars = struct.unpack(f"<{length}H", raw)
            out = []
            for i, c in enumerate(chars):
                k = self.ensure_keys((i + 1) * 2)
                kw = k[2 * i] | (k[2 * i + 1] << 8)
                out.append(c ^ kw ^ ((0xAAAA + i) & 0xFFFF))
            return "".join(chr(c) for c in out)
        else:
            k = self.ensure_keys(length)
            return "".join(chr(raw[i] ^ k[i] ^ ((0xAA + i) & 0xFF)) for i in range(length))

    def read_str_block(self):
        marker = self.u8()
        if marker in (0x00, 0x73):
            return self.read_str()
        if marker in (0x01, 0x1B):
            off = self.i32()
            saved = self.pos
            self.pos = off  # absolute offset in loose img
            s = self.read_str()
            self.pos = saved
            return s
        raise WzParseError(f"bad string marker 0x{marker:02X} at {self.pos - 1}")

    def compressed_int(self):
        b = self.i8()
        if b == -0x80:
            return self.i32()
        return b

    def parse_property_list(self):
        count = self.compressed_int()
        if count < 0 or count > 100000:
            raise WzParseError(f"bad count {count} at {self.pos}")
        nodes = []
        for _ in range(count):
            name = self.read_str_block()
            ptype = self.u8()
            nodes.append(self.parse_property(name, ptype))
        return nodes

    def parse_property(self, name, ptype):
        if ptype == 0x00:
            return Node(name, "null")
        if ptype in (0x02, 0x0B):
            return Node(name, "short", self.i16())
        if ptype in (0x03, 0x13):
            return Node(name, "int", self.compressed_int())
        if ptype == 0x14:
            return Node(name, "long", struct.unpack("<q", self.read(8))[0])
        if ptype == 0x04:
            sub = self.u8()
            if sub == 0x80:
                return Node(name, "float", self.f32())
            if sub == 0x00:
                return Node(name, "float", 0.0)
            raise WzParseError(f"bad float sub 0x{sub:02X} at {self.pos}")
        if ptype == 0x05:
            return Node(name, "double", self.f64())
        if ptype == 0x08:
            return Node(name, "string", self.read_str_block())
        if ptype == 0x09:
            block_len = self.u32()
            content_start = self.pos
            block_end = self.pos + block_len
            node = self.parse_extended(name, block_end)
            natural_end = self.pos
            self.pos = block_end
            node.rng = (block_len, content_start, natural_end)
            return node
        raise WzParseError(f"unknown property type 0x{ptype:02X} at {self.pos - 1} (name={name!r})")

    def parse_extended(self, name, block_end):
        marker = self.u8()
        if marker in (0x01, 0x1B):
            off = self.i32()
            saved = self.pos
            self.pos = off
            iname = self.read_str()
            self.pos = saved
        elif marker in (0x00, 0x73):
            iname = self.read_str()
        else:
            raise WzParseError(f"bad extended marker 0x{marker:02X} at {self.pos - 1}")

        if iname == "Property":
            self.u16()  # reserved 0
            return Node(name, "sub", children=self.parse_property_list())
        if iname == "Canvas":
            self.u8()  # 0
            flag = self.u8()
            node = Node(name, "canvas")
            if flag == 1:
                self.u16()
                node.children = self.parse_property_list()
            start = self.pos
            node.png_raw = self.data[start:block_end]
            self.pos = block_end
            return node
        if iname == "Shape2D#Vector2D":
            x = self.compressed_int()
            y = self.compressed_int()
            return Node(name, "vector", (x, y))
        if iname == "Shape2D#Convex2D":
            cnt = self.compressed_int()
            node = Node(name, "convex", children=[])
            for _ in range(cnt):
                ptype = self.u8()  # nested extended: always 0x09 per MapleLib
                node.children.append(self.parse_property(name, ptype))
            return node
        if iname == "UOL":
            self.u8()  # 0
            sub = self.u8()
            if sub == 0:
                return Node(name, "uol", self.read_str())
            if sub == 1:
                off = self.i32()
                saved = self.pos
                self.pos = off
                v = self.read_str()
                self.pos = saved
                return Node(name, "uol", v)
            raise WzParseError("bad uol subtype")
        if iname == "Sound_DX8":
            node = Node(name, "sound")
            node.png_raw = self.data[self.pos:block_end]
            self.pos = block_end
            return node
        raise WzParseError(f"unknown extended header {iname!r}")


def detect_iv(data):
    """Try known IVs; return (iv_name, keystream) whose 'Property' header decodes."""
    global IV_ACTIVE
    for name, iv in (("GMS", IV_GMS), ("MSEA", IV_MSEA), ("CLASSIC", IV_CLASSIC)):
        try:
            r = Reader(data, iv)
            IV_ACTIVE = iv
            r.keys = None
            if r.u8() != 0x73:
                continue
            s = r.read_str()
            if s == "Property":
                return name, iv
        except Exception:
            continue
    raise WzParseError("no IV matched; header not 'Property'")


IV_ACTIVE = IV_GMS


def parse_img(data, iv_name=None):
    """Parse a loose img file; returns root Node (kind='imgroot')."""
    global IV_ACTIVE
    if iv_name is None:
        iv_name, iv = detect_iv(data)
    else:
        iv = {"GMS": IV_GMS, "MSEA": IV_MSEA, "CLASSIC": IV_CLASSIC}[iv_name]
        IV_ACTIVE = iv
    r = Reader(data, iv)
    r.keys = None
    if r.u8() != 0x73:
        raise WzParseError("img does not start with 0x73")
    s = r.read_str()
    if s != "Property":
        raise WzParseError(f"header string {s!r} != 'Property'")
    if r.u16() != 0:
        raise WzParseError("image prologue version != 0")
    root = Node("", "imgroot", children=r.parse_property_list())
    if r.pos != len(data):
        sys.stderr.write(f"[wzimg] note: {len(data) - r.pos} trailing bytes\n")
    return root


# ---------------------------------------------------------------- writer

class Writer:
    def __init__(self):
        self.buf = bytearray()
        self.cache = {}  # string -> absolute offset of its length prefix

    # -- primitives
    def w(self, b):
        self.buf += b

    def u8(self, v):
        self.buf.append(v & 0xFF)

    def i8(self, v):
        self.buf += struct.pack("<b", v)

    def u16(self, v):
        self.w(struct.pack("<H", v))

    def i16(self, v):
        self.w(struct.pack("<h", v))

    def i32(self, v):
        self.w(struct.pack("<i", v))

    def u32(self, v):
        self.w(struct.pack("<I", v & 0xFFFFFFFF))

    def f32(self, v):
        self.w(struct.pack("<f", v))

    def f64(self, v):
        self.w(struct.pack("<d", v))

    # -- strings
    def write_str(self, s):
        """length-prefixed encrypted string (no marker byte)"""
        s = s if s is not None else ""
        if len(s) == 0:
            self.u8(0)
            return
        unicode_ = any(ord(c) > 0x7F for c in s)
        n = len(s)
        if unicode_:
            if n >= 0x7F:
                self.u8(0x7F)
                self.i32(n)
            else:
                self.i8(n)
            chars = [ord(c) for c in s]
            self.ensure_keys(n * 2 + 1)
            for i, c in enumerate(chars):
                kw = self.keys[2 * i] | (self.keys[2 * i + 1] << 8)
                self.u16((c ^ kw ^ ((0xAAAA + i) & 0xFFFF)) & 0xFFFF)
        else:
            if n > 0x7F:
                self.u8(0x80)
                self.i32(n)
            else:
                self.i8(-n)
            self.ensure_keys(n + 1)
            for i in range(n):
                self.u8(ord(s[i]) ^ self.keys[i] ^ ((0xAA + i) & 0xFF))

    def write_str_value(self, s, inline_marker=0x00, cached_marker=0x01):
        """WriteStringValue with string cache (MapleLib semantics)."""
        s = s if s is not None else ""
        if len(s) > 4 and s in self.cache:
            self.u8(cached_marker)
            self.i32(self.cache[s])
        else:
            self.u8(inline_marker)
            off = len(self.buf)
            self.write_str(s)
            if len(s) > 4:
                self.cache[s] = off

    def compressed_int(self, v):
        if (v + 127) & 0xFFFFFFFF > 254 or v + 127 < 0:
            self.u8(0x80)
            self.i32(v)
        else:
            self.i8(v)

    def ensure_keys(self, size):
        if self.keys is None or len(self.keys) < size:
            self.keys = get_keystream(IV_ACTIVE, max(size, 4096))
        return self.keys

    # -- nodes
    def write_property_list(self, nodes):
        self.u16(0)
        self.compressed_int(len(nodes))
        for n in nodes:
            # v83-era files: entry NAMES use marker pair 0x00/0x01 (observed in
            # BeiDou client imgs); header strings still use 0x73/0x1B.
            self.write_str_value(n.name, 0x00, 0x01)
            self.write_property(n)

    def write_property(self, n):
        k = n.kind
        if k == "null":
            self.u8(0x00)
        elif k == "short":
            self.u8(0x02)
            self.i16(n.value)
        elif k == "int":
            self.u8(0x03)
            self.compressed_int(n.value)
        elif k == "float":
            self.u8(0x04)
            if n.value == 0:
                self.u8(0x00)
            else:
                self.u8(0x80)
                self.f32(n.value)
        elif k == "double":
            self.u8(0x05)
            self.f64(n.value)
        elif k == "string":
            self.u8(0x08)
            self.write_str_value(n.value, 0x00, 0x01)
        elif k == "sub":
            self.u8(0x09)
            # write_property_list already emits the u16(0) reserved field
            self._extended("Property", lambda: self.write_property_list(n.children))
        elif k == "vector":
            self.u8(0x09)
            self._extended("Shape2D#Vector2D", lambda: (self.compressed_int(n.value[0]), self.compressed_int(n.value[1])))
        elif k == "uol":
            self.u8(0x09)
            self._extended("UOL", lambda: (self.u8(0), self.write_str_value(n.value, 0x00, 0x01)))
        elif k == "canvas":
            self.u8(0x09)
            def body():
                self.write_str_value("Canvas", 0x73, 0x1B)
                self.u8(0)
                if n.children:
                    self.u8(1)
                    # write_property_list emits the u16(0) reserved field itself
                    self.write_property_list(n.children)
                else:
                    self.u8(0)
                self.w(n.png_raw or b"")
            self._extended(None, body)
        elif k == "sound":
            # Sound_DX8: 扩展头后直接跟 Sound_DX8 envelope (GUID + wavFormat + MP3)
            self.u8(0x09)
            self._extended("Sound_DX8", lambda: self.w(n.png_raw or b""))
        elif k in ("convex", "long"):
            raise WzParseError(f"writer does not support {k} yet")
        else:
            raise WzParseError(f"unknown kind {k}")

    def _extended(self, header, body_fn):
        """0x09 + int32(content_size) + body; len == bytes after the int32 (verified
        against original client imgs: lenfield == natural_content, delta +0)."""
        self.u32(0)  # placeholder
        start = len(self.buf)
        if header is not None:
            self.write_str_value(header, 0x73, 0x1B)
        body_fn()
        length = len(self.buf) - start
        self.buf[start - 4:start] = struct.pack("<i", length)


def write_img(root, iv_name="GMS"):
    global IV_ACTIVE
    IV_ACTIVE = {"GMS": IV_GMS, "MSEA": IV_MSEA, "CLASSIC": IV_CLASSIC}[iv_name]
    w = Writer()
    w.keys = None
    w.write_str_value("Property", 0x73, 0x1B)
    w.u16(0)
    w.compressed_int(len(root.children))
    for n in root.children:
        w.write_str_value(n.name, 0x00, 0x01)
        w.write_property(n)
    return bytes(w.buf)


# ---------------------------------------------------------------- XML import/export

def xml_to_node(xml_path):
    """Import server XMLWZ-format xml into a Node tree."""
    tree = ET.parse(xml_path)
    root_el = tree.getroot()
    root = Node("", "imgroot")
    for child in root_el:
        root.children.append(_el_to_node(child))
    return root


def _el_to_node(el):
    tag = el.tag
    name = el.get("name", "")
    if tag == "imgdir":
        n = Node(name, "sub")
        for child in el:
            n.children.append(_el_to_node(child))
        return n
    if tag == "int":
        return Node(name, "int", int(el.get("value")))
    if tag == "string":
        return Node(name, "string", el.get("value", ""))
    if tag == "float":
        return Node(name, "float", float(el.get("value")))
    if tag == "double":
        return Node(name, "double", float(el.get("value")))
    if tag == "short":
        return Node(name, "short", int(el.get("value")))
    if tag == "long":
        return Node(name, "long", int(el.get("value")))
    if tag == "vector":
        return Node(name, "vector", (int(el.get("x")), int(el.get("y"))))
    if tag == "null":
        return Node(name, "null")
    if tag == "canvas":
        n = Node(name, "canvas", png_raw=b"")
        for child in el:
            n.children.append(_el_to_node(child))
        return n
    if tag == "uol":
        return Node(name, "uol", el.get("value", ""))
    if tag == "sound":
        return Node(name, "sound", png_raw=b"")
    raise ValueError(f"unknown XML tag {tag!r} (name={name!r})")


def _node_to_el(n):
    if n.kind == "imgroot":
        el = ET.Element("imgdir")
        el.set("name", "img")
        for c in n.children:
            el.append(_node_to_el(c))
        return el
    if n.kind == "sub":
        el = ET.Element("imgdir")
        el.set("name", n.name)
        for c in n.children:
            el.append(_node_to_el(c))
        return el
    if n.kind in ("int", "short", "long"):
        el = ET.Element(n.kind)
        el.set("name", n.name)
        el.set("value", str(n.value))
        return el
    if n.kind == "string":
        el = ET.Element("string")
        el.set("name", n.name)
        el.set("value", n.value if n.value is not None else "")
        return el
    if n.kind in ("float", "double"):
        el = ET.Element(n.kind)
        el.set("name", n.name)
        el.set("value", repr(float(n.value)))
        return el
    if n.kind == "vector":
        el = ET.Element("vector")
        el.set("name", n.name)
        el.set("x", str(n.value[0]))
        el.set("y", str(n.value[1]))
        return el
    if n.kind == "null":
        el = ET.Element("null")
        el.set("name", n.name)
        return el
    if n.kind == "canvas":
        el = ET.Element("canvas")
        el.set("name", n.name)
        for c in n.children:
            el.append(_node_to_el(c))
        return el
    if n.kind == "uol":
        el = ET.Element("uol")
        el.set("name", n.name)
        el.set("value", n.value or "")
        return el
    raise ValueError(n.kind)


def node_to_xml(root, path):
    el = _node_to_el(root)
    _indent(el)
    ET.ElementTree(el).write(path, encoding="utf-8", xml_declaration=True)


def _indent(el, level=0):
    pad = "\n" + "  " * level
    if len(el):
        if not el.text or not el.text.strip():
            el.text = pad + "  "
        for child in el:
            _indent(child, level + 1)
            if not child.tail or not child.tail.strip():
                child.tail = pad + "  "
        if not el[-1].tail or not el[-1].tail.strip():
            el[-1].tail = pad
    else:
        if level and (not el.tail or not el.tail.strip()):
            el.tail = pad


# ---------------------------------------------------------------- debug dump

def dump_tree(node, depth=0, maxdepth=2):
    pad = "  " * depth
    if node.kind == "sub" or node.kind == "imgroot":
        line = f"{pad}{node.name or '(root)'} [{len(node.children)}]"
        out = [line]
        if depth < maxdepth:
            for c in node.children:
                out.append(dump_tree(c, depth + 1, maxdepth))
        return "\n".join(o for o in out if o)
    return f"{pad}{node.name} = {node.value!r} ({node.kind})"


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser(description="loose .img codec (BeiDou v83 client)")
    ap.add_argument("cmd", choices=["parse", "build", "roundtrip", "iv"])
    ap.add_argument("file")
    ap.add_argument("-o", "--out", default=None)
    ap.add_argument("--iv", default=None, choices=["GMS", "MSEA", "CLASSIC"])
    args = ap.parse_args()

    data = open(args.file, "rb").read()
    if args.cmd == "iv":
        print(detect_iv(data))
    elif args.cmd == "parse":
        root = parse_img(data, args.iv)
        print(dump_tree(root, maxdepth=2))
    elif args.cmd == "roundtrip":
        root = parse_img(data, args.iv)
        out = write_img(root, args.iv or "GMS")
        same = out == data
        print(f"parsed {len(root.children)} roots; rewrite {'IDENTICAL' if same else f'DIFFERS ({len(out)} vs {len(data)} bytes)'}")
        if not same:
            if args.out:
                open(args.out, "wb").write(out)
                print(f"rewritten to {args.out}")
            for i, (a, b) in enumerate(zip(data, out)):
                if a != b:
                    print(f"first diff at 0x{i:X}: {a:02X} vs {b:02X}")
                    break
    elif args.cmd == "build":
        root = xml_to_node(args.file)
        out = write_img(root, args.iv or "GMS")
        open(args.out, "wb").write(out)
        print(f"built {args.out} ({len(out)} bytes)")
