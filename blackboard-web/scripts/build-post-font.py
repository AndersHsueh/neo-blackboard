#!/usr/bin/env python3
"""Build the #42 D4 PDF-export CJK font subset and its charset list.

Usage:
  python3 blackboard-web/scripts/build-post-font.py --source <NotoSansSC-VF.ttf> [--license <LICENSE>] [--check]

--source   The variable TrueType font `Variable/TTF/Subset/NotoSansSC-VF.ttf` from the
           official notofonts/noto-cjk release Sans2.004 asset
           https://github.com/notofonts/noto-cjk/releases/download/Sans2.004/02_NotoSansCJK-TTF-VF.zip
           (zip sha256 b73a1f90988d6ccc3f60ce44ee3d1e82479a92710cd49cd950950c9adab50f1e).
           Its sha256 must equal SOURCE_SHA256 below, otherwise the script stops.
--license  Optional path to the OFL text shipped in the same release; copied verbatim to
           blackboard-web/assets/fonts/OFL-NotoSansSC.txt.
--check    Do not write; rebuild in a temp dir and fail if the committed outputs differ.

Outputs (committed) in blackboard-web/assets/fonts/:
  post-cjk-subset.<hash>.ttf     glyf-outline TrueType subset, hinting dropped
  post-cjk-charset.<hash>.json   every code point in the subset's cmap
  post-cjk-manifest.json         stable entry point naming the two hashed files
  build-record.json              source, tool versions, parameters, sizes, sha256
<hash> = first 10 hex chars of the file's sha256.

Steps: instantiate the variable font at wght=400 (fontTools varLib.instancer), then
pyftsubset with --no-hinting and no OpenType layout features. Same input + same
fontTools version => byte-identical output (verified by running twice).
Requires Python 3 and fontTools (tested with fontTools 4.65.0).
"""
import argparse
import hashlib
import io
import json
import os
import shutil
import sys
import tempfile

SOURCE_URL = "https://github.com/notofonts/noto-cjk/releases/download/Sans2.004/02_NotoSansCJK-TTF-VF.zip"
SOURCE_MEMBER = "Variable/TTF/Subset/NotoSansSC-VF.ttf"
SOURCE_SHA256 = "d68bafcb48a2707749396aa12bbbd833cb70401f3a9a689fd2902c7e0d295964"
LICENSE_SHA256 = "6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2"
SOURCE_VERSION = "Sans2.004"
HASH_LEN = 10

HERE = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.normpath(os.path.join(HERE, "..", "assets", "fonts"))

# PRD r3 3.5 / QPR-10 / F-03: ASCII, common Chinese punctuation, full-width forms,
# GB2312 level 1+2 hanzi (6763), hiragana, katakana, and the placeholder U+25A1.
PUNCTUATION = "，。！？；：“”‘’（）《》〈〉【】…—～、"
NO_MISSING_SAMPLE = "ASCII abc 123，中文标点！（全角）中文汉字：啊、座。日本語：ひらがな、カタカナ。"
PDF_LABELS = [
    "项目 / 作者 / 发帖时间 / 帖子序号（seq）",
    "Project / Author / Posted at / Post number (seq)",
    "プロジェクト / 投稿者 / 投稿日時 / 投稿番号（seq）",
    "北京时间，UTC+8",
]


def gb2312_codepoints():
    cps = set()
    for hi in range(0xA1, 0xF8):
        for lo in range(0xA1, 0xFF):
            try:
                ch = bytes([hi, lo]).decode("gb2312")
            except UnicodeDecodeError:
                continue
            cps.add(ord(ch))
    return cps


def wanted_codepoints():
    gb = gb2312_codepoints()
    han = {c for c in gb if 0x4E00 <= c <= 0x9FFF}
    want = set(gb)  # GB2312 rows 1-9 symbols (punctuation, full-width, kana, ...) + 6763 hanzi
    want |= set(range(0x20, 0x7F))  # ASCII printable
    want |= set(range(0xFF01, 0xFF5F))  # full-width forms
    want |= set(range(0x3000, 0x3040))  # CJK symbols and punctuation (PRD r3.1)
    want |= set(range(0xFF00, 0xFFF0))  # halfwidth and fullwidth forms (PRD r3.1)
    want |= {0x25A1}  # placeholder for missing glyphs
    # Characters used by the PRD r3.1 samples and PDF labels that fall outside the ranges above:
    # F-03 no-missing sample contains U+8A9E (not in GB2312); the ja-JP PDF label
    # "投稿日時" contains U+6642 and "プロジェクト" contains U+30FC.
    want |= {ord(c) for c in NO_MISSING_SAMPLE + "".join(PDF_LABELS)}
    want |= set(range(0x3041, 0x3097))  # hiragana
    want |= set(range(0x30A1, 0x30FB))  # katakana
    want |= {ord(c) for c in PUNCTUATION}
    return want, han


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def build(source, out_dir):
    from fontTools import subset
    from fontTools.ttLib import TTFont
    from fontTools.varLib import instancer
    import fontTools

    actual = sha256_file(source)
    if actual != SOURCE_SHA256:
        sys.exit(f"source sha256 mismatch: {actual} != {SOURCE_SHA256}")

    want, han = wanted_codepoints()
    if len(han) != 6763:
        sys.exit(f"GB2312 hanzi count {len(han)} != 6763")

    with tempfile.TemporaryDirectory() as tmp:
        vf = TTFont(source)
        static = instancer.instantiateVariableFont(vf, {"wght": 400}, inplace=False, updateFontNames=False)
        static_path = os.path.join(tmp, "static-regular.ttf")
        static.recalcTimestamp = False
        static.save(static_path)

        sub_path = os.path.join(tmp, "subset.ttf")
        args = [
            static_path,
            "--unicodes=" + ",".join("U+%04X" % c for c in sorted(want)),
            "--no-hinting",
            "--layout-features=",
            "--name-IDs=*",
            "--output-file=" + sub_path,
        ]
        subset.main(args)

        font = TTFont(sub_path)
        if "glyf" not in font or "CFF " in font or "CFF2" in font:
            sys.exit("subset is not a glyf-outline TrueType font")
        cmap = sorted(font.getBestCmap().keys())
        source_cmap = set(TTFont(source).getBestCmap().keys())
        missing = sorted((want & source_cmap) - set(cmap))
        if missing:
            sys.exit("subset misses requested code points: " + " ".join("U+%04X" % c for c in missing))
        if 0x25A1 not in cmap:
            sys.exit("placeholder U+25A1 missing from subset")

        ttf_bytes = open(sub_path, "rb").read()
        ttf_hash = hashlib.sha256(ttf_bytes).hexdigest()
        ttf_name = f"post-cjk-subset.{ttf_hash[:HASH_LEN]}.ttf"

        charset = {"version": 1, "font": ttf_name, "codepoints": cmap}
        json_bytes = (json.dumps(charset, ensure_ascii=True, separators=(",", ":")) + "\n").encode("ascii")
        json_hash = hashlib.sha256(json_bytes).hexdigest()
        json_name = f"post-cjk-charset.{json_hash[:HASH_LEN]}.json"

        manifest = {
            "version": 1,
            "font": "/assets/fonts/" + ttf_name,
            "charset": "/assets/fonts/" + json_name,
        }
        manifest_bytes = (json.dumps(manifest, ensure_ascii=True, indent=2) + "\n").encode("ascii")

        record = {
            "source": {
                "name": "Noto Sans SC (variable, wght 100-900)",
                "release": SOURCE_VERSION,
                "url": SOURCE_URL,
                "member": SOURCE_MEMBER,
                "sha256": SOURCE_SHA256,
                "bytes": os.path.getsize(source),
                "license": "SIL Open Font License 1.1",
                "licenseSha256": LICENSE_SHA256,
            },
            "staticInstance": {"wght": 400, "bytes": os.path.getsize(static_path), "sha256": sha256_file(static_path)},
            "tools": {"python": sys.version.split()[0], "fontTools": fontTools.version},
            "parameters": {
                "instancer": "fontTools.varLib.instancer wght=400",
                "subset": "--no-hinting --layout-features= --name-IDs=* --unicodes=<requested set>",
            },
            "coverage": {
                "requestedCodepoints": len(want),
                "gb2312Hanzi": len(han),
                "cmapCodepoints": len(cmap),
                "requestedButNotInSource": ["U+%04X" % c for c in sorted(want - source_cmap)],
                "extraInCmap": ["U+%04X" % c for c in sorted(set(cmap) - want)],
                "glyphs": len(font.getGlyphOrder()),
            },
            "outputs": {
                ttf_name: {"bytes": len(ttf_bytes), "sha256": ttf_hash},
                json_name: {"bytes": len(json_bytes), "sha256": json_hash},
                "post-cjk-manifest.json": {
                    "bytes": len(manifest_bytes),
                    "sha256": hashlib.sha256(manifest_bytes).hexdigest(),
                },
            },
        }
        record_bytes = (json.dumps(record, ensure_ascii=False, indent=2) + "\n").encode("utf-8")

    os.makedirs(out_dir, exist_ok=True)
    files = {
        ttf_name: ttf_bytes,
        json_name: json_bytes,
        "post-cjk-manifest.json": manifest_bytes,
        "build-record.json": record_bytes,
    }
    return files, record


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--source", required=True)
    ap.add_argument("--license")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--out", default=OUT_DIR)
    a = ap.parse_args()

    files, record = build(a.source, a.out if not a.check else tempfile.mkdtemp())
    if a.license:
        lic = sha256_file(a.license)
        if lic != LICENSE_SHA256:
            sys.exit(f"license sha256 mismatch: {lic}")

    if a.check:
        bad = []
        for name, data in files.items():
            p = os.path.join(a.out, name)
            if not os.path.exists(p) or open(p, "rb").read() != data:
                bad.append(name)
        if bad:
            sys.exit("committed outputs differ: " + ", ".join(bad))
        print("check ok: outputs are reproducible")
        return

    # Replace previously generated hashed files (moved to a trash dir, never deleted).
    keep = set(files) | {"OFL-NotoSansSC.txt"}
    stale = [n for n in os.listdir(a.out) if n not in keep and (n.startswith("post-cjk-subset.") or n.startswith("post-cjk-charset."))]
    if stale:
        trash = os.path.join(os.path.dirname(os.path.abspath(a.out)), ".font-trash")
        os.makedirs(trash, exist_ok=True)
        for n in stale:
            shutil.move(os.path.join(a.out, n), os.path.join(trash, n))
    for name, data in files.items():
        with open(os.path.join(a.out, name), "wb") as f:
            f.write(data)
    if a.license:
        shutil.copyfile(a.license, os.path.join(a.out, "OFL-NotoSansSC.txt"))
    print(json.dumps(record, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
