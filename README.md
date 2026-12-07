# MediaVault Manager

面向 macOS 的本地加密媒体资产管理与 Cryptomator 密文变更联动工具。

在**不接触任何明文云端上传、不修改 Cryptomator 原始加密结构**的前提下，提供加密图库浏览、精准去重、增量密文批次追踪、单文件按需取回与完整性校验能力。

![MediaVault Manager Preview](./public/preview.png)

## 核心功能

- **零泄露隐私底座**
  - 本地索引采用 SQLCipher AES-256 整库加密，密钥由 macOS Keychain（Electron `safeStorage`）托管；
  - 缩略图采用 AES-256-GCM 加密落盘，内存中即时解密渲染，进程级禁用 Chromium 磁盘 HTTP 缓存；
  - 保险库一旦在 Cryptomator 中锁定，立即清空内存缓存并自动隐藏所有媒体预览与文件名。
- **媒体图库与精准整理**
  - 支持按目录层级 / 平铺视图浏览、格式筛选、多维排序、收藏与自定义标签；
  - 增量扫描自动识别文件重命名与跨目录移动，完整保留标签、收藏与备份状态；
  - 基于内容 SHA-256 精确分组重复文件，内置每组至少保留 1 份原件的安全防线，二次确认后移入系统废纸篓。
- **网盘上传批次与索引联动**
  - 锁定态扫描本地 `.c9r` 密文增删改变化，生成待上传清单（支持导出零明文 Markdown 清单与 Finder 定位）；
  - 手动上传至百度网盘后一键确认，自动联动更新本地媒体备份状态；作废未确认批次自动回滚；
  - 支持按 Cryptomator 体积公式自动关联单文件密文路径，一键生成单文件按需下载清单。
- **恢复与完整性校验中心**
  - **本机快速恢复**：选择从云端下载的 `.c9r` 文件或目录，校验 SHA-256 后自动精准归位，绝不覆盖已有文件；
  - **密文完整性核对**：对照历史基准快照逐文件核对本地或外部冷备目录，分级展示正常 / 缺失 / 异常 / 额外明细；
  - **媒体抽查与索引**：解锁态一键抽查图片/视频解码可读性，支持强制重建全量索引；
  - **换机迁移**：使用自定义口令（scrypt + AES-256-GCM）导出/还原 `.mvbackup` 加密数据库备份。
- **macOS 原生质感与个性化**
  - 支持浅色 / 深色 / 跟随系统外观、11 套内置强调色 + 自定义取色、液态玻璃（Liquid Glass）参数微调、状态圆点配色与启动动画时长配置。

## 日常备份工作流

```text
1. 解锁保险库并放入媒体 → 点击「刷新图库索引」       （状态：待备份）
2. 锁定保险库 →「网盘上传批次」生成上传清单          （状态：待上传百度网盘）
3. 手动将变动密文上传至百度网盘 → 点击「确认并联动索引」（状态：已上传百度网盘）
```

## 环境要求

- macOS（Apple Silicon / Intel）
- Node.js >= 20
- [Cryptomator](https://cryptomator.org/)
- 可选：`ffmpeg` / `ffprobe`（用于视频时长解析与缩略图抽取，可通过 `brew install ffmpeg` 安装）

## 快速开始

```bash
# 安装依赖
npm install

# 启动桌面应用（开发模式）
npm run dev

# 类型检查
npm run typecheck

# 生产构建
npm run build

# 运行全套隔离自动化测试（M1–M5，不触碰真实媒体库）
npm run test:all
```

## 技术栈

- **桌面端**：Electron 34、TypeScript
- **前端**：React 19、Vite 6、Tailwind CSS 4、Lucide Icons
- **存储与媒体**：`better-sqlite3-multiple-ciphers`（SQLCipher）、`sharp`、`ffmpeg` / `ffprobe`

## 数据存储说明

所有本地索引、加密缩略图与配置均保存在系统应用数据目录（`~/Library/Application Support/mediavault-manager/vault-data`），不会写入项目目录或修改你的 Cryptomator 原始保险库。
