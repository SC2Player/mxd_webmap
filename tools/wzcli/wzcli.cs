// wzcli.cs - MapleStory WZ/IMG CLI 工具
// 引用 MapleLib.dll (net48, 出自 HaSuite) 编译:
//   [.NET Framework 自带编译器] 在 Framework64\v4.0.30319 目录下:
//   csc.exe /r:MapleLib.dll /out:wzcli.exe wzcli.cs
// 命令:
//   wzcli listwz <List.wz>                    解密列出 List.wz 全部条目
//   wzcli listwz-add <List.wz> <entry>        添加条目并保存
//   wzcli listwz-remove <List.wz> <entry>     删除条目并保存
//   wzcli dump <img> [maxdepth]               解析 img 并打印节点树
//   wzcli img2xml <img> <out.xml>             img -> XML (MapleLib ExportXml)
//   wzcli verify <img>                        MapleLib 深度解析 + 全树遍历验证
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Linq;
using MapleLib.WzLib;
using MapleLib.WzLib.Util;
using MapleLib.WzLib.WzProperties;

public static class WzCli
{
    static int Main(string[] args)
    {
        try
        {
            Console.OutputEncoding = Encoding.UTF8;
            if (args.Length < 2) { Usage(); return 2; }
            switch (args[0])
            {
                case "listwz": return CmdListWz(args[1]);
                case "listwz-add": return CmdListWzAdd(args[1], args[2]);
                case "listwz-remove": return CmdListWzRemove(args[1], args[2]);
                case "dump": return CmdDump(args[1], args.Length > 2 ? int.Parse(args[2]) : 3);
                case "img2xml": return CmdImg2Xml(args[1], args[2]);
                case "verify": return CmdVerify(args[1]);
                case "tilecheck": return CmdTileCheck(args[1], args.Length > 2 ? args.Skip(2).ToArray() : null);
                case "exportpng": return CmdExportPng(args[1], args[2]);
                case "addpiece": return CmdAddPiece(args);
                case "addcanvas": return CmdAddCanvas(args);
                case "addcanvas-at": return CmdAddCanvasAt(args);
                case "replacepng": return CmdReplacePng(args);
                default: Usage(); return 2;
            }
        }
        catch (Exception e)
        {
            Console.WriteLine("ERROR: " + e.Message);
            if (e.InnerException != null) Console.WriteLine("  inner: " + e.InnerException.Message);
            return 1;
        }
    }

    static void Usage()
    {
        Console.WriteLine("wzcli - MapleStory WZ/IMG 工具 (MapleLib net48)");
        Console.WriteLine("  listwz <List.wz>                列出条目");
        Console.WriteLine("  listwz-add <List.wz> <entry>    加条目");
        Console.WriteLine("  listwz-remove <List.wz> <entry> 删条目");
        Console.WriteLine("  dump <img> [maxdepth]           打印节点树");
        Console.WriteLine("  img2xml <img> <out.xml>         导出 XML");
        Console.WriteLine("  verify <img>                    深度解析验证");
        Console.WriteLine("  tilecheck <map.img> [候选set...]  检查候选 tile set 对地图 piece 的覆盖率");
        Console.WriteLine("  exportpng <img> <outDir>          导出 img 全部 canvas 为 PNG + manifest.json");
        Console.WriteLine("  addpiece <objImg> <l0> <l1> <png...>   追加自定义 piece (root/l0/l1/<n>/0, 每张 PNG=独立单帧 obj)");
        Console.WriteLine("  addcanvas <img> <parent> <name> <png>   替换/插入 canvas 节点 (如 miniMap/canvas)");
        Console.WriteLine("  addcanvas-at <img> <path> <png> <ox> <oy> [z]  深路径 canvas 替换/插入 (如 MapLink/14/link/linkImg), 中间 imgdir 自动创建");
        Console.WriteLine("  replacepng <objImg> <l0> <l1> <piece> <png>  替换 piece 像素");
    }

    static WzImageProperty FindChildS(WzImageProperty p, string name)
    {
        if (p == null || p.WzProperties == null) return null;
        foreach (WzImageProperty c in p.WzProperties)
            if (c.Name == name) return c;
        return null;
    }

    static WzImageProperty FindChildIn(IList<WzImageProperty> props, string name)
    {
        if (props == null) return null;
        foreach (WzImageProperty c in props) if (c.Name == name) return c;
        return null;
    }

    static WzCanvasProperty MakeCanvas(string pngPath)
    {
        System.Drawing.Bitmap bmp = new System.Drawing.Bitmap(pngPath);
        WzCanvasProperty cp = new WzCanvasProperty("0");
        cp.PngProperty = new WzPngProperty();
        cp.PngProperty.SetImage(bmp);
        cp.PngProperty.Width = bmp.Width;
        cp.PngProperty.Height = bmp.Height;
        cp.PngProperty.Format = 2;
        cp.PngProperty.Format2 = 0;
        WzVectorProperty origin = new WzVectorProperty("origin");
        origin.X = new WzIntProperty("x", 0);
        origin.Y = new WzIntProperty("y", 0);
        cp.WzProperties.Add(origin);
        WzIntProperty z = new WzIntProperty("z", 0);
        cp.WzProperties.Add(z);
        return cp;
    }

    static void SaveLooseImg(WzImage img, string imgPath)
    {
        using (var ms = new MemoryStream())
        {
            var w = new WzBinaryWriter(ms, WzTool.GetIvByMapleVersion(WzMapleVersion.GMS));
            img.SaveImage(w, true, true);
            w.Flush();
            File.WriteAllBytes(imgPath, ms.ToArray());
        }
    }

    static int CmdAddCanvas(string[] args)
    {
        // addcanvas <img> <parentName> <nodeName> <png> [originX originY]
        // 替换/插入 canvas 节点 (MapleLib 序列化, 与客户端格式一致)
        if (args.Length < 5) { Console.WriteLine("参数不足"); return 2; }
        string imgPath = args[1], parentName = args[2], nodeName = args[3], pngPath = args[4];
        int ox = args.Length > 5 ? int.Parse(args[5]) : 0;
        int oy = args.Length > 6 ? int.Parse(args[6]) : 0;
        byte[] imgBytes = File.ReadAllBytes(imgPath);
        using (WzImage img = OpenImgBytes(imgBytes))
        {
            img.ParseEverything = true;
            WzImageProperty parent = FindChildIn(img.WzProperties, parentName);
            if (parent == null) { parent = new WzSubProperty(parentName); img.WzProperties.Add(parent); }
            WzImageProperty oldNode = FindChildS(parent, nodeName);
            if (oldNode != null) parent.WzProperties.Remove(oldNode);
            WzCanvasProperty cp = MakeCanvas(pngPath);
            cp.Name = nodeName;
            foreach (WzImageProperty c in cp.WzProperties)
                if (c.Name == "origin" && c is WzVectorProperty)
                {
                    WzVectorProperty v = (WzVectorProperty)c;
                    v.X = new WzIntProperty("x", ox);
                    v.Y = new WzIntProperty("y", oy);
                }
            parent.WzProperties.Add(cp);
            SaveLooseImg(img, imgPath);
            Console.WriteLine("CANVAS-OK " + parentName + "/" + nodeName);
        }
        return 0;
    }

    static int CmdAddCanvasAt(string[] args)
    {
        // addcanvas-at <img> <path/to/canvas> <png> <originX> <originY> [z]
        // 深路径 canvas 替换/插入: 中间 imgdir 不存在则自动创建; 替换时重建 origin/z 子节点
        if (args.Length < 7) { Console.WriteLine("参数不足"); return 2; }
        string imgPath = args[1];
        string[] segs = args[2].Split('/');
        string pngPath = args[3];
        int ox, oy, z;
        if (!int.TryParse(args[4], out ox) || !int.TryParse(args[5], out oy) ||
            !int.TryParse(args.Length > 6 ? args[6] : "0", out z))
        { Console.WriteLine("参数应为整数"); return 2; }
        foreach (string s in segs)
            if (s.Length == 0 || s != s.Trim()) { Console.WriteLine("非法路径段: " + s); return 2; }
        byte[] imgBytes = File.ReadAllBytes(imgPath);
        using (WzImage img = OpenImgBytes(imgBytes))
        {
            img.ParseEverything = true;
            IList<WzImageProperty> cur = img.WzProperties;
            for (int i = 0; i < segs.Length - 1; i++)
            {
                WzImageProperty next = FindChildIn(cur, segs[i]);
                if (next == null)
                {
                    next = new WzSubProperty(segs[i]);
                    cur.Add(next);
                }
                if (next.WzProperties == null)
                { Console.WriteLine("节点 " + segs[i] + " 不支持子属性: " + next.GetType().Name); return 2; }
                cur = next.WzProperties;
            }
            string nodeName = segs[segs.Length - 1];
            WzImageProperty oldNode = FindChildIn(cur, nodeName);
            if (oldNode != null) cur.Remove(oldNode);
            WzCanvasProperty cp = MakeCanvas(pngPath);
            cp.Name = nodeName;
            foreach (WzImageProperty c in cp.WzProperties)
            {
                if (c.Name == "origin" && c is WzVectorProperty)
                {
                    WzVectorProperty v = (WzVectorProperty)c;
                    v.X = new WzIntProperty("x", ox);
                    v.Y = new WzIntProperty("y", oy);
                }
                else if (c.Name == "z" && c is WzIntProperty)
                {
                    ((WzIntProperty)c).Value = z;
                }
            }
            cur.Add(cp);
            SaveLooseImg(img, imgPath);
            Console.WriteLine("CANVAS-AT-OK " + args[2] + " " + ox + "," + oy + " z=" + z);
        }
        return 0;
    }

    static int CmdAddPiece(string[] args)
    {
        // 追加自定义 piece 到根目录: root/<l0>/<l1>/<objN>/0 (客户端 obj 路径 = oS/l0/l1/l2/frame)
        // 每张 PNG 成为独立单帧 obj (l2=自动编号, frame=0)
        if (args.Length < 5) { Console.WriteLine("参数不足"); return 2; }
        string imgPath = args[1], l0 = args[2], l1 = args[3];
        var pngs = new List<string>();
        for (int i = 4; i < args.Length; i++) pngs.Add(args[i]);
        byte[] imgBytes = File.ReadAllBytes(imgPath);
        using (WzImage img = OpenImgBytes(imgBytes))
        {
            img.ParseEverything = true;
            WzImageProperty l0p = FindChildIn(img.WzProperties, l0);
            if (l0p == null) { l0p = new WzSubProperty(l0); img.WzProperties.Add(l0p); }
            WzImageProperty l1p = FindChildS(l0p, l1);
            if (l1p == null) { l1p = new WzSubProperty(l1); l0p.WzProperties.Add(l1p); }
            var added = new List<int>();
            foreach (string png in pngs)
            {
                int next = 0;
                if (l1p.WzProperties != null)
                    foreach (WzImageProperty c in l1p.WzProperties)
                    {
                        int v;
                        if (int.TryParse(c.Name, out v) && v >= next) next = v + 1;
                    }
                var objSub = new WzSubProperty(next.ToString());
                WzCanvasProperty cp = MakeCanvas(png);
                cp.Name = "0";
                objSub.WzProperties.Add(cp);
                l1p.WzProperties.Add(objSub);
                added.Add(next);
            }
            SaveLooseImg(img, imgPath);
            Console.WriteLine("ADDED " + string.Join(",", added));
        }
        return 0;
    }

    static int CmdReplacePng(string[] args)
    {
        if (args.Length < 6) { Console.WriteLine("参数不足"); return 2; }
        string imgPath = args[1], l0 = args[2], l1 = args[3], piece = args[4], png = args[5];
        byte[] imgBytes = File.ReadAllBytes(imgPath);
        using (WzImage img = OpenImgBytes(imgBytes))
        {
            img.ParseEverything = true;
            WzImageProperty l0p = FindChildIn(img.WzProperties, l0);
            if (l0p == null) { Console.WriteLine("l0 不存在"); return 1; }
            WzImageProperty l1p = FindChildS(l0p, l1);
            if (l1p == null) { Console.WriteLine("l1 不存在"); return 1; }
            WzImageProperty pc = FindChild(l1p, piece);
            if (pc != null && pc.PropertyType == WzPropertyType.SubProperty)
                pc = FindChildS(pc, "0");
            if (pc == null || pc.PropertyType != WzPropertyType.Canvas) { Console.WriteLine("piece not canvas"); return 1; }
            System.Drawing.Bitmap bmp = new System.Drawing.Bitmap(png);
            ((WzCanvasProperty)pc).PngProperty.SetImage(bmp);
            ((WzCanvasProperty)pc).PngProperty.Width = bmp.Width;
            ((WzCanvasProperty)pc).PngProperty.Height = bmp.Height;
            SaveLooseImg(img, imgPath);
            Console.WriteLine("REPLACED " + piece);
        }
        return 0;
    }

    // ---------------- exportpng ----------------
    static WzVectorProperty GetVec(WzImageProperty p, string name)
    {
        return FindChild(p, name) as WzVectorProperty;
    }

    static int CmdExportPng(string imgPath, string outDir)
    {
        Directory.CreateDirectory(outDir);
        using (WzImage img = OpenImg(imgPath))
        {
            img.ParseEverything = true;
            img.ParseImage(false);
            var manifest = new Dictionary<string, object>();
            ExportWalk(img.WzProperties, Path.GetFileNameWithoutExtension(imgPath), outDir, manifest);
            string mf = Path.Combine(outDir, "manifest.json");
            var json = new StringBuilder("{");
            bool first = true;
            foreach (var kv in manifest)
            {
                if (!first) json.Append(",");
                first = false;
                var m = (Dictionary<string, object>)kv.Value;
                string origin = m.ContainsKey("origin") ? "[" + m["origin"] + "]" : "null";
                string png = (string)m["png"];
                string extra = m.ContainsKey("z") ? ",\"z\":" + m["z"] : "";
                json.Append("\"" + kv.Key + "\":{\"png\":\"" + png.Replace("\\", "/") + "\",\"origin\":" + origin + extra + "}");
            }
            json.Append("}");
            File.WriteAllText(mf, json.ToString(), Encoding.UTF8);
            Console.WriteLine("导出完成: " + manifest.Count + " canvas -> " + outDir);
        }
        return 0;
    }

    static void ExportWalk(IList<WzImageProperty> props, string rel, string outDir, Dictionary<string, object> manifest)
    {
        foreach (WzImageProperty p in props)
        {
            string childRel = rel + "/" + p.Name;
            if (p.PropertyType == WzPropertyType.Canvas)
            {
                WzCanvasProperty cp = (WzCanvasProperty)p;
                System.Drawing.Bitmap bmp = cp.PngProperty.GetBitmap();
                if (bmp == null) continue;
                string safe = childRel.Replace('/', '_');
                foreach (char bad in Path.GetInvalidFileNameChars())
                    safe = safe.Replace(bad, '_');   // 节点名可能含 ':' 等非法字符 (如私服字体节点)
                if (safe.Length > 180)               // 防超长路径
                    safe = safe.Substring(0, 180) + "_" + safe.GetHashCode().ToString("X");
                string pngPath = Path.Combine(outDir, safe + ".png");
                bmp.Save(pngPath, System.Drawing.Imaging.ImageFormat.Png);
                var rec = new Dictionary<string, object> { { "png", safe + ".png" } };
                WzVectorProperty origin = GetVec(p, "origin");
                if (origin != null) rec["origin"] = origin.X.Value + "," + origin.Y.Value;
                WzImageProperty z = FindChild(p, "z");
                if (z != null && z.PropertyType == WzPropertyType.Int) rec["z"] = ((WzIntProperty)z).Value;
                manifest[childRel] = rec;
            }
            else if (p.PropertyType == WzPropertyType.SubProperty && p.WzProperties != null && p.WzProperties.Count > 0)
            {
                // 叶子级的 sub 也记录 (obj frame 容器等)
                bool hasCanvas = false;
                foreach (WzImageProperty c in p.WzProperties)
                    if (c.PropertyType == WzPropertyType.Canvas) { hasCanvas = true; break; }
                if (hasCanvas)
                {
                    // 该 sub 直接含 canvas: 记录容器本身不含 png, 由子 canvas 带路径
                }
                ExportWalk(p.WzProperties, childRel, outDir, manifest);
            }
        }
    }

    // ---------------- tilecheck ----------------
    // 收集地图用到的 (u,name) piece, 对每个候选 set 检查覆盖率
    static WzImageProperty FindChild(WzImageProperty p, string name)
    {
        if (p == null || p.WzProperties == null) return null;
        foreach (WzImageProperty c in p.WzProperties)
            if (c.Name == name) return c;
        return null;
    }

    static int CmdTileCheck(string mapImg, string[] candidates)
    {
        // mapImg 在 Data/Map/Map/MapX/xx.img → Tile 在 Data/Map/Tile
        string tileDir = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(mapImg), "..", "..", "Tile"));

        HashSet<string> need = new HashSet<string>();
        string curTs = "";
        using (WzImage map = OpenImg(mapImg))
        {
            foreach (WzImageProperty layer in map.WzProperties)
            {
                WzImageProperty info = FindChild(layer, "info");
                WzStringProperty ts = FindChild(info, "tS") as WzStringProperty;
                if (ts != null && !string.IsNullOrEmpty(ts.Value)) curTs = ts.Value;
                WzImageProperty tile = FindChild(layer, "tile");
                if (tile == null || tile.WzProperties == null) continue;
                foreach (WzImageProperty t in tile.WzProperties)
                {
                    if (t.PropertyType != WzPropertyType.SubProperty) continue;
                    WzStringProperty u = FindChild(t, "u") as WzStringProperty;
                    WzIntProperty no = FindChild(t, "no") as WzIntProperty;
                    if (u == null || string.IsNullOrEmpty(u.Value) || no == null) continue;
                    need.Add(u.Value + "/" + no.Value);
                }
            }
        }
        Console.WriteLine("当前 tS=" + curTs + ", 地图 piece 需求 " + need.Count + " 个");

        string[] sets = candidates != null && candidates.Length > 0
            ? candidates
            : Directory.GetFiles(tileDir, "*.img").Select(Path.GetFileNameWithoutExtension).ToArray();

        foreach (string set in sets)
        {
            string p = Path.Combine(tileDir, set + ".img");
            if (!File.Exists(p)) { Console.WriteLine(set + ": 文件不存在"); continue; }
            try
            {
                using (WzImage img = OpenImg(p))
                {
                    HashSet<string> have = new HashSet<string>();
                    foreach (WzImageProperty cat in img.WzProperties)
                    {
                        if (cat.PropertyType != WzPropertyType.SubProperty || cat.WzProperties == null) continue;
                        foreach (WzImageProperty piece in cat.WzProperties)
                            have.Add(cat.Name + "/" + piece.Name);
                    }
                    List<string> missing = new List<string>();
                    foreach (string n in need) if (!have.Contains(n)) missing.Add(n);
                    string dims = "";
                    WzImageProperty bsc = null;
                    foreach (WzImageProperty c in img.WzProperties)
                        if (c.Name == "bsc") { bsc = c; break; }
                    if (bsc != null && bsc.WzProperties != null && bsc.WzProperties.Count > 0)
                    {
                        WzCanvasProperty first = bsc.WzProperties[0] as WzCanvasProperty;
                        if (first != null) dims = " bsc尺寸=" + first.PngProperty.Width + "x" + first.PngProperty.Height;
                    }
                    Console.WriteLine(set + ": " + (missing.Count == 0
                        ? "OK 完全兼容 (" + have.Count + " pieces" + dims + ")"
                        : "缺 " + missing.Count + " [" + string.Join(",", missing.Take(5)) + (missing.Count > 5 ? "..." : "") + "]"));
                }
            }
            catch (Exception e)
            {
                Console.WriteLine(set + ": 解析失败 " + e.Message);
            }
        }
        return 0;
    }

    // ---------------- List.wz ----------------
    static int CmdListWz(string path)
    {
        List<string> entries = ListFileParser.ParseListFile(path, WzMapleVersion.GMS);
        Console.WriteLine("条目数: " + entries.Count);
        foreach (string s in entries) Console.WriteLine("  " + s);
        return 0;
    }

    static int CmdListWzAdd(string path, string entry)
    {
        List<string> entries = ListFileParser.ParseListFile(path, WzMapleVersion.GMS);
        if (entries.Contains(entry)) { Console.WriteLine("已存在: " + entry); return 0; }
        entries.Add(entry);
        ListFileParser.SaveToDisk(path, WzMapleVersion.GMS, entries);
        // 注意: SaveToDisk 会把最后一条的结尾换成 '/', 读取时又还原成 'g'
        // 为保持其它条目原样, 加条目后把最后一条(刚加的)拖到中间: 重写时末尾条目会加 '/'
        Console.WriteLine("已添加并保存: " + entry + " (现 " + entries.Count + " 条)");
        return 0;
    }

    static int CmdListWzRemove(string path, string entry)
    {
        List<string> entries = ListFileParser.ParseListFile(path, WzMapleVersion.GMS);
        if (!entries.Remove(entry)) { Console.WriteLine("不存在: " + entry); return 1; }
        ListFileParser.SaveToDisk(path, WzMapleVersion.GMS, entries);
        Console.WriteLine("已删除并保存: " + entry + " (现 " + entries.Count + " 条)");
        return 0;
    }

    // ---------------- img 解析 ----------------
    static WzImage OpenImg(string path)
    {
        return OpenImgBytes(File.ReadAllBytes(path));
    }

    static WzImage OpenImgBytes(byte[] bytes)
    {
        var ms = new MemoryStream(bytes);
        WzImage img = new WzImage("mem.img", ms, WzMapleVersion.GMS);
        if (!img.ParseImage(false))
            throw new InvalidDataException("ParseImage 失败");
        return img;
    }

    static int CmdDump(string path, int maxDepth)
    {
        using (WzImage img = OpenImg(path))
        {
            Console.WriteLine("解析 OK: " + Path.GetFileName(path) + ", 根节点 " + img.WzProperties.Count);
            foreach (WzImageProperty p in img.WzProperties)
                DumpProp(p, 0, maxDepth);
        }
        return 0;
    }

    static void DumpProp(WzImageProperty p, int depth, int maxDepth)
    {
        string pad = new string(' ', depth * 2);
        switch (p.PropertyType)
        {
            case WzPropertyType.SubProperty:
                Console.WriteLine(pad + p.Name + " [" + p.WzProperties.Count + "]");
                if (depth < maxDepth)
                    foreach (WzImageProperty c in p.WzProperties) DumpProp(c, depth + 1, maxDepth);
                else if (p.WzProperties.Count > 0)
                    Console.WriteLine(pad + "  ...");
                break;
            case WzPropertyType.Canvas:
                {
                    WzCanvasProperty cp = (WzCanvasProperty)p;
                    Console.WriteLine(pad + p.Name + " canvas " + cp.PngProperty.Width + "x" + cp.PngProperty.Height
                        + (cp.WzProperties.Count > 0 ? (" children=" + cp.WzProperties.Count) : ""));
                    if (depth < maxDepth)
                        foreach (WzImageProperty c in cp.WzProperties) DumpProp(c, depth + 1, maxDepth);
                    break;
                }
            case WzPropertyType.Vector:
                {
                    WzVectorProperty vp = (WzVectorProperty)p;
                    Console.WriteLine(pad + p.Name + " vec(" + vp.X.Value + "," + vp.Y.Value + ")");
                    break;
                }
            case WzPropertyType.Sound:
                {
                    WzBinaryProperty sp = (WzBinaryProperty)p;
                    Console.WriteLine(pad + p.Name + " sound " + sp.GetBytes().Length + "B");
                    break;
                }
            case WzPropertyType.Convex:
                Console.WriteLine(pad + p.Name + " convex [" + p.WzProperties.Count + "]");
                break;
            case WzPropertyType.Null:
                Console.WriteLine(pad + p.Name + " = null");
                break;
            default:
                {
                    object val = null;
                    WzIntProperty ip = p as WzIntProperty;
                    WzShortProperty sp2 = p as WzShortProperty;
                    WzLongProperty lp = p as WzLongProperty;
                    WzFloatProperty fp = p as WzFloatProperty;
                    WzDoubleProperty dp = p as WzDoubleProperty;
                    WzStringProperty stp = p as WzStringProperty;
                    WzUOLProperty up = p as WzUOLProperty;
                    if (ip != null) val = ip.Value;
                    else if (sp2 != null) val = sp2.Value;
                    else if (lp != null) val = lp.Value;
                    else if (fp != null) val = fp.Value;
                    else if (dp != null) val = dp.Value;
                    else if (stp != null) val = stp.Value;
                    else if (up != null) val = up.Value;
                    Console.WriteLine(pad + p.Name + " = " + (val == null ? "?" : val.ToString())
                        + " (" + p.PropertyType + ")");
                    break;
                }
        }
    }

    static int CmdImg2Xml(string imgPath, string outPath)
    {
        using (WzImage img = OpenImg(imgPath))
        {
            using (StreamWriter sw = new StreamWriter(outPath, false, Encoding.UTF8))
            {
                img.ExportXml(sw, true, 0);
            }
        }
        Console.WriteLine("已导出: " + outPath);
        return 0;
    }

    static int CmdVerify(string path)
    {
        int[] counts = new int[20];
        int canvases = 0;
        using (WzImage img = OpenImg(path))
        {
            Walk(img.WzProperties, 0, counts, ref canvases);
            Console.WriteLine("深度解析 OK: " + Path.GetFileName(path));
            Console.WriteLine("  根子节点: " + img.WzProperties.Count);
            Console.WriteLine("  总节点: " + Count(counts));
            Console.WriteLine("  canvas: " + canvases);
            Console.WriteLine("  按类型: " + Summarize(counts));
        }
        return 0;
    }

    static long Count(int[] counts)
    {
        long t = 0;
        foreach (int c in counts) t += c;
        return t;
    }

    static string Summarize(int[] counts)
    {
        string[] names = { "null", "short", "int", "float", "double", "string", "sub", "canvas", "vector", "convex", "uol", "sound", "lua", "long", "raw", "?15", "?16", "?17", "?18", "?19" };
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < counts.Length; i++)
            if (counts[i] > 0) sb.Append(names[i]).Append('=').Append(counts[i]).Append(' ');
        return sb.ToString();
    }

    static void Walk(IList<WzImageProperty> props, int depth, int[] counts, ref int canvases)
    {
        foreach (WzImageProperty p in props)
        {
            counts[(int)p.PropertyType]++;
            switch (p.PropertyType)
            {
                case WzPropertyType.Canvas:
                    {
                        canvases++;
                        WzCanvasProperty cp = (WzCanvasProperty)p;
                        long len = (long)cp.PngProperty.Width * cp.PngProperty.Height; // 触发 png 头解析
                        if (len < 0) throw new InvalidDataException("canvas 尺寸异常: " + p.FullPath);
                        if (cp.WzProperties != null && cp.WzProperties.Count > 0)
                            Walk(cp.WzProperties, depth + 1, counts, ref canvases);
                        break;
                    }
                case WzPropertyType.SubProperty:
                case WzPropertyType.Convex:
                    if (p.WzProperties != null && p.WzProperties.Count > 0)
                        Walk(p.WzProperties, depth + 1, counts, ref canvases);
                    break;
                case WzPropertyType.Sound:
                    {
                        WzBinaryProperty sp = (WzBinaryProperty)p;
                        sp.GetBytes(); // 触发 sound 解析
                        break;
                    }
            }
        }
    }
}
