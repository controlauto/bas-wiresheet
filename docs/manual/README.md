# User manual

`docs/BAS_Wire_Sheet_User_Manual.pdf` is built from this folder. Edit `manual.html`, never the PDF.

| File | What it is |
|---|---|
| `manual.html`, `manual.css` | Text and style. The version, contents, figure numbers and block reference are filled in by the build. |
| `shots.cjs` | Takes every screenshot from the panel, on made-up sites with simulated controllers. It also runs the example of chapter 4. |
| `build.cjs` | Makes the PDF. |

```bash
python tools/bench/bench.py 18921 --manual &         # a new bench: the tutorial starts from an empty virtual controller
node docs/manual/shots.cjs /tmp/shots
FONTS=/path/to/fonts node docs/manual/build.cjs /tmp/shots
```

Both scripts need Playwright (`PLAYWRIGHT`) and Chromium (`CHROME`). `FONTS` is a folder with `inter.woff2` and `mono.woff2`, from the
npm packages `@fontsource-variable/inter` and `@fontsource-variable/jetbrains-mono`; without it a system font is used. Screenshots are
not kept in the repository. Never take them on a real installation.
