"""Create the deterministic managed resource-pack seed asset (run once during setup)."""
from __future__ import annotations

import json
import zipfile
from pathlib import Path


def main() -> None:
    root = Path(__file__).resolve().parent.parent
    out = root / "seed-assets" / "Aurora-Welcome.zip"
    out.parent.mkdir(parents=True, exist_ok=True)
    entries = {
        "pack.mcmeta": json.dumps(
            {
                "pack": {
                    "pack_format": 15,
                    "description": "Aurora 星轨欢迎资源包 · 由 Aurora 更新平台托管",
                }
            },
            ensure_ascii=False,
            indent=2,
        ),
        "assets/minecraft/lang/zh_cn.json": json.dumps(
            {
                "menu.online": "Aurora 星轨 · 联机",
                "menu.singleplayer": "单人星轨旅程",
                "menu.multiplayer": "群星大厅",
                "menu.options": "星轨设置…",
                "menu.quit": "回到现实",
                "multiplayer.title": "Aurora 星轨大厅",
            },
            ensure_ascii=False,
            indent=2,
        ),
        "pack.png": b"",
    }
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as z:
        for name, body in entries.items():
            data = body.encode("utf-8") if isinstance(body, str) else body
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            z.writestr(info, data)
    print(out)


if __name__ == "__main__":
    main()
