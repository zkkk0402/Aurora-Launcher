# Aurora 星轨启动器

Aurora 星轨是面向 Minecraft Java 版的第三方启动器与内容更新平台，包含 Windows 桌面客户端和本地管理后台。桌面客户端基于 Plain Craft Launcher（PCL）源码独立修改。

## 功能

- Windows 客户端支持正版与离线登录、自动识别游戏版本和启动游戏。
- 客户端可连接后台，检查并同步 Mod、材质和扩展内容，查看公告。
- 管理后台提供 Mod、材质和公告管理，内容可在同步后发布给客户端。

## 目录

- `launcher-platform/` — Node.js 后台、管理页面和接口文档。
- `PCL-Aurora/PCL-main/` — 定制的 PCL 桌面源码及其依赖源码。
- `build/build_pcl.py` — Windows 桌面客户端的两阶段构建脚本。

## 启动后台

需要 Node.js 24。在项目根目录运行

```powershell
cd launcher-platform
.\start-backend.cmd
```

也可以运行 `node server/server.mjs`。默认管理页面位于 [http://127.0.0.1:8787/admin/](http://127.0.0.1:8787/admin/)。首次运行会在本地创建数据目录。默认仅供本机开发使用，部署到其他环境前请根据项目配置设置管理员凭据和访问方式。

## 构建客户端

需要 Windows、支持 C# 13 的 .NET SDK（如 .NET 9 或更新版本）、.NET Framework 4.8 开发包及 Python 3.10 或更新版本。运行

```powershell
python build/build_pcl.py
```

脚本会还原依赖，使用 Windows 框架 MSBuild 和 .NET SDK 完成两阶段构建，日志写入本地 `.build/`。客户端输出位于 `PCL-Aurora/PCL-main/Plain Craft Launcher 2/bin/`。构建脚本已按仓库相对路径整理，尚未在全新开发环境验证。

## 上游署名与许可

- PCL 原作者龙腾猫跃 [@LTCatt](https://github.com/LTCatt)，上游源码 [Meloong-Git/PCL](https://github.com/Meloong-Git/PCL)（[@Meloong-Git](https://github.com/Meloong-Git)）。
- 感谢协力开发者 HerobrineXia 及 PCL 社区。PCL [赞助入口](https://meloong.com/afd/a/LTCat)。
- 本项目为第三方独立修改版，与 PCL 官方无隶属关系。PCL 的许可与使用指南见 [LICENCE](PCL-Aurora/PCL-main/LICENCE)，MeloongCore 许可见 [LICENSE.txt](PCL-Aurora/PCL-main/MeloongCore/LICENSE.txt)。其他组件按各自许可使用。

## 上传范围

本仓库不包含已导入的整合包、Mod、材质、服务器列表、后台数据库、运行日志或打包发布产物。PCL 自身的构建资源与依赖仍保留。使用时请在后台上传你有权使用的内容并执行同步。
