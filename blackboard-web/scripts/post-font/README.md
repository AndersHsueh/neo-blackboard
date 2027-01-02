# PDF 导出字体的复现方法（#42 D4）

依据 PRD r3.4，sha256 2d89df53064f438ea7a5306e3e9d96d3fefc4a7548d0a86f435457a07a24564c。

| 文件 | 内容 |
|---|---|
| blackboard-web/scripts/post-font/codepoints.json | 构建脚本读取的输入：GB2312 范围、Unicode 区段和其他字符 |
| blackboard-web/scripts/post-font/build-config.json | 源字体 Noto Sans SC 2.004、下载地址、压缩包和字体的 sha256、实例化参数、pyftsubset 参数、fontTools 版本 |
| blackboard-web/scripts/post-font/requirements.txt | 固定的 fontTools 版本 |
| blackboard-web/scripts/build-post-font.py | 构建脚本 |
| blackboard-web/assets/fonts/ | 提交的产物及 build-record.json（包含输入文件的 sha256） |

在仓库根目录执行（Linux，Python 3；生成时使用 Python 3.13.5）：

```sh
WORK="$(mktemp -d)"
python3 -m venv "$WORK/venv"
"$WORK/venv/bin/pip" install -r blackboard-web/scripts/post-font/requirements.txt

curl -fsSL -o "$WORK/02_NotoSansCJK-TTF-VF.zip" \
  https://github.com/notofonts/noto-cjk/releases/download/Sans2.004/02_NotoSansCJK-TTF-VF.zip
echo "b73a1f90988d6ccc3f60ce44ee3d1e82479a92710cd49cd950950c9adab50f1e  $WORK/02_NotoSansCJK-TTF-VF.zip" | sha256sum -c -

"$WORK/venv/bin/python" blackboard-web/scripts/build-post-font.py \
  --zip "$WORK/02_NotoSansCJK-TTF-VF.zip" --out "$WORK/rebuilt"

diff -r "$WORK/rebuilt" blackboard-web/assets/fonts && echo identical
```

已有解压后的字体时，可以校验后直接使用：

```sh
echo "d68bafcb48a2707749396aa12bbbd833cb70401f3a9a689fd2902c7e0d295964  /path/to/NotoSansSC-VF.ttf" | sha256sum -c -
python3 blackboard-web/scripts/build-post-font.py --source /path/to/NotoSansSC-VF.ttf --check
```

不带 --out 和 --check 运行会重新生成并替换 blackboard-web/assets/fonts/ 中的产物；旧的带 hash 文件会移到 blackboard-web/.font-trash/。文件名变化后请同步更新仓库根目录的 NOTICE。
