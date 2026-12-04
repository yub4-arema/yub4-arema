# フォント

Zen Kaku Gothic New (SIL Open Font License 1.1、`OFL.txt`) を、カードで使う文字だけに絞ったもの。

`generate-cards.mjs` の `PROFILE` の日本語を変えたら、元の TTF ([google/fonts](https://github.com/google/fonts/tree/main/ofl/zenkakugothicnew)) から作り直す。

```sh
TEXT="湯葉あれまプログラミングができない電気通信大学情報理工学域Ⅰ類ベンチャー工房帰属"
for w in Regular Medium Bold; do
  pyftsubset ZenKakuGothicNew-$w.ttf --unicodes="U+0020-007E,U+00B7" --text="$TEXT" \
    --flavor=woff2 --layout-features='*' --output-file=ZenKakuGothicNew-$w-subset.woff2
done
```
