# 软件目录版本核实

官网与桌面 App 共用 `website/data/apps.json`。每项的 `currentRelease.version/source/checkedAt` 是最近一次已核实的版本、出处及日期；版本对应的 `architecture`、`minimumMacOS` 和三语兼容说明一起更新。目录无需让访客逐款请求上游 API。

## 定期发现

```sh
npm run check:releases
# 单项重新查询
npm run check:releases -- --ids iina,ezntfs
```

扫描使用 GitHub 官方 Release API 及 LibreOffice、ImageOptim、Krita、VLC、Mozilla Firefox、Thunderbird、Blender、Cog、Chrome Web Store 的官方页面、发行目录或版本服务。NetNewsWire 选择 Mac 渠道；Orkas 从 Mac 安装资产解析产品版本；保留 Beta 等上游版本标记。Screenity 通过 Chrome 官方更新元数据确认商店实际分发版本，查询失败时 GitHub Release 仅作为待复核候选。GitHub CLI `gh` 使用当前已授权账号的只读 API 访问，Actions 使用只读工作流令牌；巡检不执行软件或下载安装包。

输出位于已忽略的 `reports/catalog-releases.json` 和 `reports/catalog-releases.md`，每项包含原记录指纹、当前版本、候选版本、官方来源、发行资产及系统/芯片证据片段。状态包括：

- `unchanged`：当前官方版本与目录记录一致。
- `changed`：发行版本、标签或已观测的官方发行资产身份改变，进入兼容性核实。
- `review`：发行渠道仍有待独立确认的证据。
- `unavailable`：查询失败；报告保留已核实的现有事实，不把失败当作无变化。

查询具有并发上限、同主机间隔、限次重试和限流保护。GitHub Actions 的 `catalog-release-check.yml` 每周执行检查并保存候选报告，工作流内容权限为只读。官网 Pages 推送发布和 App 正式发布仍沿用原项目入口。

本机的 `reports/catalog-release-identities.json` 保留已确认目录对应的发行身份，首次从已有完整巡检报告建立。GitHub API 提供的发行 ID、资产 ID、摘要、更新时间、名称和大小共同用于识别同版本替换；官方页面则比较可见的版本、发行来源及资产链接。只有观测身份发生变化才额外查询该 GitHub 标签的 README。网络失败和待核验候选保留旧身份，定向复查也不会清除其他项目的身份。较早的巡检报告没有资产 ID 和摘要，首次取得这些字段时补充基线；如果上游未提供可比较的元数据，则无法仅凭版本查询发现同 URL 的内容替换。GitHub Actions 在全新检出时可使用目录内已保存的身份，本机巡检缓存仍保存在本机。

## 核实发行包

当发行说明与 README 不足以确认新版本要求时，macOS 维护环境可检查已从官方发布渠道获取的本地包：

```sh
python3 scripts/inspect-macos-release.py /path/to/official.dmg --output reports/package-evidence.json
```

支持本地 .app、只读 DMG、ZIP、tar 压缩包及单独的 Mach-O 程序。结果包括 Info.plist 的版本与最低系统声明、实际 Mach-O 架构和每个切片的最低系统、捆绑二进制的声明上限。工具不运行程序、不安装、不自动确认 DMG 许可证；可选辅助组件的上限与应用基本启动下限需结合实际功能判断。文件名标注的架构不能单独证明实际二进制架构；安装器和其他渠道的要求仍可根据具体发行版官方资料、源码或静态包检查核实。工具没有目标系统的运行测试能力。

```sh
npm run test:release-inspector
```

## 同步已核实的变化

核实完成的条目可保存为 `reports/catalog-release-review.json`（示例为虚构软件，实际使用扫描报告中精确的 ID、原记录指纹、版本和官方来源）：

```json
{
  "changes": [
    {
      "id": "example-app",
      "baselineHash": "<baselineHash from reports/catalog-releases.json>",
      "version": "2.1.0",
      "source": "https://example.com/releases/2.1.0",
      "checkedAt": "2026-12-31",
      "architecture": {"support": "both", "source": "https://example.com/releases/2.1.0"},
      "minimumMacOS": {"version": "13", "intelVersion": "12", "source": "https://example.com/releases/2.1.0"},
      "compatibility": {"zh": "Apple Silicon 需 macOS 13，Intel 需 macOS 12。", "en": "macOS 13+ on Apple Silicon, 12+ on Intel.", "ja": "Apple Silicon はmacOS 13以降、Intel は12以降。"},
      "evidence": {"version": "官方发行版本与下载资产一致。", "architecture": "分别核对 Apple Silicon 与 Intel 安装包。", "minimumMacOS": "已检查两个安装包的主程序与运行库声明。"}
    }
  ]
}
```

`architecture.support` 与 `minimumMacOS` 使用目录既有格式。CLI 构建渠道或浏览器扩展可分别用有来源的 `kind: "variable"` 或 `kind: "browser"`。缺失芯片支持或最低系统证据时，候选留在报告供继续核实。若扫描没有确认实际分发渠道，独立核实结果以 `distributionEvidence` 记录说明。复核清单只含本次确认的条目。

```sh
npm run apply:release-review
```

应用入口要求扫描指纹仍与本地对应条目一致，检查版本、来源、三语说明和兼容性证据是否完整，再原子写入目录。变更的版本特定三语兼容说明保存在 `currentRelease.compatibility`，网站及 App 生成器优先读取该版本说明。已核实的发行身份保存在 `currentRelease.identity`（如果官方渠道已确认）。未变或未经确认的条目保留原数据。只有目录实际变化后，才复用 `npm run build:search` 生成官网三语页面、Markdown、结构化数据及 App 的 `desktop-v1.json`，并执行既有校验。空复核清单直接成功退出。

日期 `checkedAt` 表示版本及其兼容性证据核实日期；仅查到相同版本时，查询时间保留在巡检报告中，避免例行检查造成全目录数据变动。
