#!/usr/bin/env python3
"""Патчноут релиза: Markdown → блоки `patchNotes` для `POST /api/version`.

    python3 scripts/patch_notes.py ops/patchnotes/0.2b100.md      # проверить и показать JSON
    python3 scripts/release_sign.py … --patch-notes ops/patchnotes/0.2b100.md

Поддерживается ровно то, что умеет экран обновления (web/src/interface/update_screen.js,
проверка — server/src/updates.rs::normalize_patch_notes):

    # Заголовок патчноута                 ← первый `#` — заголовок статьи
    ## Раздел                             ← `##`/`###` — подзаголовок
    Абзац текста. **Жирное** допустимо.   ← строки подряд — один абзац
    - пункт списка                        ← `-`/`*` подряд — один список
    ![Подпись](0.2b100-hero.png)          ← картинка: png, jpg, jpeg, webp, gif
    ![Подпись](0.2b100-demo.mp4 "0.2b100-poster.jpg")  ← видео (mp4, webm), обложка по желанию

Медиа — имена файлов рядом с .md (без папок и ссылок наружу). Скрипт проверяет, что
они есть, и печатает, что загрузить на сервер в `releases/notes/` (дата-каталог
сервера, ZALI_DATA_DIR) — до публикации, иначе сервер её отклонит. Имена с номером
версии (`0.2b100-…`) — чтобы патчноуты разных релизов не перезаписывали картинки друг друга.
"""
import json
import re
import sys
from pathlib import Path

IMAGE_EXTS = {"png", "jpg", "jpeg", "webp", "gif"}
VIDEO_EXTS = {"mp4", "webm"}
SAFE_NAME = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$")
MEDIA_LINE = re.compile(r'^!\[(?P<caption>[^\]]*)\]\((?P<src>[^)\s]+)(?:\s+"(?P<poster>[^"]+)")?\)$')
# Пределы — те же, что у сервера: ошибка здесь дешевле, чем 400 при публикации.
MAX_BLOCKS = 80
MAX_BYTES = 64 * 1024


class PatchNotesError(ValueError):
    pass


def _media(name, exts, base, line_no):
    name = name.strip()
    if not SAFE_NAME.match(name):
        raise PatchNotesError(f"строка {line_no}: «{name}» — только имя файла рядом с .md (латиница, цифры, . _ -)")
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext not in exts:
        raise PatchNotesError(f"строка {line_no}: «{name}» — допустимы {', '.join(sorted(exts))}")
    if not (base / name).is_file():
        raise PatchNotesError(f"строка {line_no}: файла «{name}» нет рядом с {base}")
    return name


def parse(text, base):
    """Markdown → (patchNotes, [имена медиафайлов])."""
    title = ""
    blocks = []
    media = []
    paragraph = []
    items = []

    def flush():
        if paragraph:
            blocks.append({"type": "text", "text": " ".join(paragraph).strip()})
            paragraph.clear()
        if items:
            blocks.append({"type": "list", "items": list(items)})
            items.clear()

    for line_no, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line:
            flush()
            continue
        if line.startswith("# ") and not title and not blocks and not paragraph and not items:
            title = line[2:].strip()
            continue
        if line.startswith("## ") or line.startswith("### "):
            flush()
            blocks.append({"type": "heading", "text": line.lstrip("#").strip()})
            continue
        if line[:2] in ("- ", "* "):
            if paragraph:
                flush()
            items.append(line[2:].strip())
            continue
        found = MEDIA_LINE.match(line)
        if found:
            flush()
            src = found["src"]
            ext = src.rsplit(".", 1)[-1].lower() if "." in src else ""
            caption = found["caption"].strip()
            if ext in VIDEO_EXTS:
                block = {"type": "video", "src": _media(src, VIDEO_EXTS, base, line_no), "caption": caption}
                media.append(block["src"])
                if found["poster"]:
                    block["poster"] = _media(found["poster"], IMAGE_EXTS, base, line_no)
                    media.append(block["poster"])
            else:
                if found["poster"]:
                    raise PatchNotesError(f"строка {line_no}: обложка бывает только у видео")
                block = {"type": "image", "src": _media(src, IMAGE_EXTS, base, line_no), "caption": caption}
                media.append(block["src"])
            blocks.append(block)
            continue
        if items:
            flush()
        paragraph.append(line)
    flush()

    if not blocks:
        raise PatchNotesError("в патчноуте нет ни одного блока")
    if len(blocks) > MAX_BLOCKS:
        raise PatchNotesError(f"больше {MAX_BLOCKS} блоков")
    notes = {"title": title, "blocks": blocks}
    if len(json.dumps(notes, ensure_ascii=False).encode()) > MAX_BYTES:
        raise PatchNotesError(f"патчноут больше {MAX_BYTES // 1024} КиБ")
    return notes, list(dict.fromkeys(media))


def load(path):
    path = Path(path)
    return parse(path.read_text(encoding="utf-8"), path.resolve().parent)


def upload_hint(path, media):
    base = Path(path).resolve().parent
    if not media:
        return ""
    files = " ".join(str(base / name) for name in media)
    return ("Загрузите медиа на сервер до публикации (каталог releases/notes/ в ZALI_DATA_DIR):\n"
            f"  {files}")


def main(argv):
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    try:
        notes, media = load(argv[1])
    except (OSError, PatchNotesError) as e:
        print(f"Ошибка: {e}", file=sys.stderr)
        return 1
    print(json.dumps(notes, ensure_ascii=False, indent=2))
    hint = upload_hint(argv[1], media)
    if hint:
        print(hint, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
