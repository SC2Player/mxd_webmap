# -*- coding: utf-8 -*-
"""一次性迁移: 修正被旧版「世界中心」语义写坏的 miniMap.centerX/centerY。

v83 客户端约定 (HaCreator SaveMiniMap / MapleNecrocer / Odyssey / 官方原始数据核对):
  miniMap.centerX/centerY = 画布左上角世界坐标取负, 黄点 = (人物世界坐标 + centerX/centerY) / 2^mag。
旧版 regenMinimap 误写 centerX = VR.left + W/2 (世界中心), 导致黄点偏到右下角。
本脚本把「恰好等于 VR 中心」的 miniMap 改回 centerX = -VR.left, centerY = -VR.top,
客户端 img 与服务端两份 XML 同步, 写前备份 (.mmfixbak)。
"""
import os, sys, shutil

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))   # webmap/ 根目录
sys.path.insert(0, HERE)
import wzimg
import server

IV = server.IV
GMS = server.GMS


def child_int(node, name, default=None):
    if node is None:
        return default
    for c in node.children or []:
        if c.name == name:
            try:
                return int(c.value)
            except (TypeError, ValueError):
                return default
    return default


def main():
    ids = server.load_editable_maps()
    fixed, skipped = [], []
    for mid in ids:
        img_path = server.map_img_path(mid)
        if not os.path.exists(img_path):
            skipped.append((mid, "img 不存在"))
            continue
        root = wzimg.parse_img(open(img_path, "rb").read(), IV)
        info = root.get("info")
        mm = root.get("miniMap")
        vrl, vrt = child_int(info, "VRLeft"), child_int(info, "VRTop")
        vrr, vrb = child_int(info, "VRRight"), child_int(info, "VRBottom")
        if None in (vrl, vrt, vrr, vrb) or vrr <= vrl or vrb <= vrt:
            skipped.append((mid, "info 无有效 VR (不动官方原始数据)"))
            continue
        mmw, mmh = child_int(mm, "width"), child_int(mm, "height")
        cx, cy = child_int(mm, "centerX"), child_int(mm, "centerY")
        if None in (mmw, mmh, cx, cy):
            skipped.append((mid, "miniMap 字段不全"))
            continue
        # 旧公式指纹: width/height = VR 尺寸 且 center = VR 中心
        is_old = (mmw == vrr - vrl and mmh == vrb - vrt
                  and cx == round((vrl + vrr) / 2) and cy == round((vrt + vrb) / 2))
        if not is_old:
            skipped.append((mid, "miniMap 非旧公式写入 (width=%s h=%s cx=%s cy=%s), 跳过" % (mmw, mmh, cx, cy)))
            continue
        new_cx, new_cy = -vrl, -vrt
        bak = img_path + ".mmfixbak"
        if not os.path.exists(bak):
            shutil.copy2(img_path, bak)
        for name, v in (("centerX", new_cx), ("centerY", new_cy)):
            n = mm.get(name)
            n.kind = "int"; n.value = v
        open(img_path, "wb").write(wzimg.write_img(root, IV))
        wzimg.parse_img(open(img_path, "rb").read(), IV)  # 自校验
        server.sync_xml_from_img(mid)
        fixed.append((mid, (cx, cy), (new_cx, new_cy)))
    print("修复 %d 张:" % len(fixed))
    for mid, old, new in fixed:
        print("  %s: centerX/centerY %s -> %s" % (mid, old, new))
    print("跳过 %d 张:" % len(skipped))
    for mid, why in skipped:
        print("  %s: %s" % (mid, why))


if __name__ == "__main__":
    main()
