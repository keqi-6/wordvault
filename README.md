# 词穹 · WordVault

一个自用为主、可分享给同学的网页版**六级词汇关系词典**。

每个单词是一颗星；词与词之间的关系分三层绑定：

| 层 | 数据来源 | 视觉 |
|---|---|---|
| 同情景常用词 / 表达 | 六级真题话题（大区 + 子类）+ KyleBing 词组 | 星座内橙黄色连线 |
| 同义 / 近义 / 反义 | WordNet（含 OMW 中文词面） | 青蓝色边，反义为红 |
| 词根词缀 | MorphoLex-en + WordNet 派生关系 | 跨天区的紫色弧线 |

**星光亮度 = 记忆强度**：复习一次就变亮，久不复习就变暗。

## 它长什么样

| 全景（情景分区） | 词根家族 |
|---|---|
| ![全景](docs/screenshots/V1-L0.png) | ![词根](docs/screenshots/A2-L0-root.png) |

| 进入星团（子类层） | 搜索与词条面板 |
|---|---|
| ![子类层](docs/screenshots/A6-L1-cluster.png) | ![搜索](docs/screenshots/B1-search.png) |

> 更多截图见 `docs/screenshots/`；`docs/tour/`、`docs/verify/` 是本地过程证据（`.gitignore` 已排除，不进仓库）。

**文档索引**（均在 `docs/`）：

| 文档 | 作用 |
|---|---|
| [需求基线.md](docs/需求基线.md) | 需求锚（v1.0，2026-09-28） |
| [接续说明.md](docs/接续说明.md) | 怎么跑、数据规模、已验证项、调试工具；**§十四 为 2026-12-11 最新状态，前文为历史快照** |
| [实现说明与偏差记录.md](docs/实现说明与偏差记录.md) | 实现与需求之间的差异及已核实事实（含 2026-12-11 学习闭环偏差与数据口径） |
| [实现蓝图.md](docs/实现蓝图.md) | 里程碑计划（2026-12-08 制定，2026-12-11 更新：M0–M4 已完成，M5 待做） |
| [题库导入报告.md](docs/题库导入报告.md) | CET-Practice → `data/exam.db` 的计数对账、cloze 映射口径与不可再分发说明 |

> **接手本项目请先读 [接续说明.md](docs/接续说明.md)** —— 里面写了：怎么跑起来、数据规模、哪些已验证、**两个已定位待修的交互 bug 及其精确复现步骤**、验收方法论（含几个"看似合理但会把画面调坏"的坏指标）、以及调试工具（HUD 诊断字段 / URL 参数 / 无头验证脚本 / 录屏抽帧）。

---

## 当前状态（已实测）

> 数字为 **2026-12-11** 对当前 `data/wordvault.db` 与 `data/exam.db` 的实测值；核对 SQL 见下一小节。

| 项 | 数值 |
|---|---|
| 入库词条 | 26,608（其中六级词 6,035，词表外卫星 11,372，其他 9,201） |
| 首期点亮 | 500 词（真题词汇表优先，ECDICT 词频补足） |
| 关系边 | 121,612 条（语义 37,275 / 形态 42,464 / 情景 41,873） |
| 词条义项 | 50,604 |
| 例句 | 30,640（真题 11,912 + Tatoeba 中英对照 18,728；机器译文 0） |
| 星相（布局） | 5 套（情景/词根/前缀/后缀/语义场），每套覆盖全部 26,608 词 |
| 搭配词块 | 52,323 |
| OMW 中文词面 | 36,816 |
| 有词根分解的词 | 14,325（首期 500 词中 311；`root` 与词本身相同的 7,642 个已按 `clean_root` 置空） |
| 离线微题 | 2,871（spelling / meaning_en2zh / meaning_zh2en / listening 各 500，context 479，collocation 392） |
| 首期 500 词的排序依据 | **真实真题词频**（62 个 docx 真题正文，已排除中考/高考级基础词） |
| 词库数据库 | data/wordvault.db（49,299,456 B；49.30 MB / 47.0 MiB） |
| 真题题库 | data/exam.db（25,206,784 B；24.0 MiB；六级 76 套 / 3,467 题 / 3,315 客观答案 / 480 section / 49 套音频；**不入 git、不可再分发**） |
| 学习记录 | review_logs 0 条、已复习 0 词（截至 2026-12-11，项目尚未被验收） |
| 已实现模块 | M0 学习闭环 · M1 题库导入 · M2 刷题 · M3 错题本/划词/备份 · M4 学习联动/星空标记（均于 2026-12-11 验证，证据见下） |

已实测通过（**2026-12-11 验证**，真实数据库 + 真实浏览器；除注明外均操作 `%TEMP%` 下的 DB 副本，真实库 sha256 不变）：

- 后端全部接口：/api/health、/api/sky、/api/scenarios、/api/word/:lemma、/api/search（含中文反查）、/api/graph、/api/assessment、/api/assessment/submit、/api/review/queue、/api/review/submit（旧单题接口，保留兼容）、/api/review/round（按词一轮结算）、/api/review/add（只改 due_at）、/api/exam/*（题库只读/音频 Range）、/api/practice/*（会话/自动保存/交卷/错题本/重做）、/api/marks（划词生词本）、/api/export/backup + /api/import/backup（学习数据备份/恢复）、/api/stats、/api/export/csv、/api/export/json
- 学习闭环（M0，2026-12-11，`dcc715f`）：一个词 2–3 题全部答完后调 **POST /api/review/round** 结算一次 → 全对升一级（L0→L1，strength≈0.2083，次日到期）；错多于对退一级；本轮用过提示/看过答案则 level 不变；错误类型写入 error_stats 并决定下一轮首题；自评不覆盖已复习词，自评答错的非 lit 词可进队列。验证：`node scripts/verify_m0_learning.mjs` 52/52 PASS（DB 副本 + 前端 tsc）
- 数据保护（M0+M2，2026-12-11，`96b25a8`/`ff173e6`）：JSON 快照（review_states / review_logs / error_stats / 机器译文，按 lemma 恢复）+ **整库 `.db` 快照**（M2：删库前用 sqlite backup API 落 `data/backups/pre_rebuild_<ts>.db`，WAL 一致，失败回退文件复制，不自动 restore）；M3 另提供学习数据备份导出/导入（merge / replace，replace 前写安全备份）。验证：`python scripts/pipeline/test_backup_restore.py` 42/42 PASS
- 题库导入（M1，2026-12-11，`96b25a8`）：CET-Practice v1.5.0 六级 76 套 → `data/exam.db`（76 套 / 3,467 题 / 3,315 客观答案 / 480 section / 49 套音频）；cloze 答案词映射 597/615（直接 437 + exchange 归一 160）。验证：`python scripts/import_cetpractice.py --verify-only` 80/80 通过
- 刷题后端（M2，2026-12-11，`ff173e6`）：/api/exam/*（套卷列表/单卷/音频 Range）与 /api/practice/*（建会话/自动保存/断点恢复/reveal/交卷判分/结果/错题本/历史）；/api/health 增 examDb，/api/stats 增 wrong / practiceSubmitted，启动迁移建 practice_* 表。验证：`node scripts/verify_m2_backend.mjs` 139/139 PASS（真实库副本 + exam.db 只读；SRS 红线 review_states 全表不变）
- 刷题前端（M2，2026-12-11，`88f471d`）：试卷库（76 套，整卷/题型）、答题卡与材料双栏、音频 Range、cloze 15 选 10、matching 段落、reading；写作/翻译按设计不评分；800ms 自动保存 + `beforeunload` keepalive + 409 恢复 + 断点续做；看答案记录 reveal；交卷只判客观题，结果页正确率/分题型/逐题解析/provenance，另有历史。验证：`node scripts/verify_m2_frontend.mjs` 64/64 PASS（headless Edge + exam.db 只读 + DB 副本）
- 错题本与备份（M3，2026-12-11，后端 `f903781` / 前端 `927f8a1`）：错题/划词/备份三 tab；错题按 paper 分组重做（同套卷一个会话，跨套多次请求），答对且未 reveal → 已掌握；划词列表/加入复习/删除/复制导出；备份导出 + merge/replace 导入（预览计数、replace 前安全备份）。验证：`node scripts/verify_m3_backend.mjs` 141/141、`node scripts/verify_m3_frontend.mjs` 72/72 PASS
- 学习联动与星空标记（M4，2026-12-11，后端 `e1b48f7` / 前端 `780876a`）：复习每题带 explanation（500 个 lit 词中 497 个非空）；答错给关系提示（同源/近义/反义，形态优先）；context 题优先真题挖空句（479 条）→ 真题原句（13,635 句索引）→ 回退词义；TopBar 标记 无/到期/错词 + 计数，星空对目标星加环提亮、不改 strength；词条面板列出真题错题并可加入复习。验证：`node scripts/verify_m4_backend.mjs` 56/56、`node scripts/verify_m4_frontend.mjs` 65/65 PASS
- 前端类型与构建（2026-12-11）：`cd web && npx tsc --noEmit` 通过；`npm --prefix web run build` 通过（含 tsc + vite build）
- 星空渲染：26,608 颗星、10 个情景大区、headless Edge（swiftshader）实测 25 fps、零控制台报错，截图见本地 docs/verify/sky-real-2.png（过程证据，未入库）

### 核对命令（2026-12-11 复核）

所有 SQL 均以只读方式打开数据库；数字口径以本小节为准，文档数字再漂移时先复跑这里。

```powershell
$db = 'data/wordvault.db'
sqlite3 -readonly -header -column $db "SELECT count(*) AS words FROM words;"
sqlite3 -readonly -header -column $db "SELECT in_cet6, is_satellite, count(*) AS n FROM words GROUP BY in_cet6, is_satellite;"
sqlite3 -readonly -header -column $db "SELECT count(*) AS senses FROM senses; SELECT count(*) AS examples FROM examples;"
sqlite3 -readonly -header -column $db "SELECT source, count(*) AS n FROM examples GROUP BY source; SELECT count(*) AS machine FROM examples WHERE is_machine = 1;"
sqlite3 -readonly -header -column $db "SELECT count(*) AS relations FROM relations; SELECT layer, count(*) AS n FROM relations GROUP BY layer;"
sqlite3 -readonly -header -column $db "SELECT count(*) AS phrases FROM phrases; SELECT count(*) AS zh_gloss FROM zh_gloss;"
sqlite3 -readonly -header -column $db "SELECT count(*) AS quiz_items FROM quiz_items; SELECT item_type, count(*) AS n FROM quiz_items GROUP BY item_type;"
sqlite3 -readonly -header -column $db "SELECT count(*) AS root_visible FROM words WHERE root <> ''; SELECT count(*) AS root_visible_lit FROM words WHERE root <> '' AND lit = 1;"
sqlite3 -readonly -header -column $db "SELECT count(*) AS layouts FROM layouts; SELECT count(*) AS clusters FROM layout_clusters; SELECT count(*) AS layout_meta FROM layout_meta;"
sqlite3 -readonly -header -column $db "SELECT count(*) AS states FROM review_states; SELECT count(*) AS logs FROM review_logs; SELECT count(*) AS touched FROM review_states WHERE total_reviews > 0;"

$exam = 'data/exam.db'
sqlite3 -readonly -header -column $exam "SELECT count(*) AS papers FROM exam_papers; SELECT count(*) AS questions FROM exam_questions;"
sqlite3 -readonly -header -column $exam "SELECT count(*) AS answers FROM exam_questions WHERE answer IS NOT NULL AND answer <> '';"
sqlite3 -readonly -header -column $exam "SELECT count(*) AS sections FROM exam_sections; SELECT count(*) AS audio FROM exam_papers WHERE audio_path IS NOT NULL;"
sqlite3 -readonly -header -column $exam "SELECT role, match_kind, count(*) AS rows, count(DISTINCT word_id) AS words FROM exam_question_words GROUP BY role, match_kind;"

# 文件大小（十进制 MB 与 MiB 两种口径都列出，避免 49.30 MB / 47.0 MiB 这类换算歧义）
Get-Item data/wordvault.db, data/exam.db | Select-Object Name, Length, @{n='MiB';e={[math]::Round($_.Length/1MB,2)}}

# 验证证据（脚本路径，均操作 DB 副本 / 只读内容库；2026-12-11 实测）
node scripts/verify_m0_learning.mjs                       # 学习闭环 52/52
node scripts/verify_m2_backend.mjs                        # M2 刷题后端 139/139（含 42/42 备份测试）
node scripts/verify_m2_frontend.mjs                       # M2 刷题前端 64/64（headless Edge + web/dist）
node scripts/verify_m3_backend.mjs                        # M3 错题本/划词/备份后端 141/141
node scripts/verify_m3_frontend.mjs                       # M3 错题本前端 72/72（headless Edge + web/dist）
node scripts/verify_m4_backend.mjs                        # M4 复习解析/关系提示/语境题后端 56/56
node scripts/verify_m4_frontend.mjs                       # M4 复习解析/星空标记前端 65/65（headless Edge + web/dist）
python scripts/pipeline/test_backup_restore.py            # 备份/恢复 42/42
python scripts/import_cetpractice.py --verify-only        # 题库导入 80/80
npm --prefix web run build                                # tsc --noEmit + vite build
```

---

## 目录结构

    wordvault/
    ├── data/            下载的原始数据 + 生成的 SQLite（.gitignore 已排除）
    │                    ├─ wordvault.db  词库 + 学习状态（SRS / 练习 / 错题 / 划词）
    │                    └─ exam.db      六级真题内容库（本机导入、只读、不入 git）
    ├── docs/            需求基线、实现说明、蓝图、题库导入报告、验收截图
    ├── scripts/         数据管线（Python）+ 下载脚本（PowerShell）+ 验证脚本
    │                    └─ verify_m0_learning.mjs / verify_m2_*.mjs / verify_m3_*.mjs / verify_m4_*.mjs
    ├── server/          Express + Node 内置 sqlite 后端
    │   └── src/         index.js（路由与静态伺服）
    │                    ├─ exam.js      /api/exam/*：题库只读、音频 Range、真题语境索引
    │                    ├─ practice.js  /api/practice/*：会话 / 自动保存 / 交卷 / 错题本 / 重做
    │                    ├─ marks.js     划词生词本 /api/marks
    │                    ├─ backup.js    学习数据导出 / 导入（merge / replace）
    │                    ├─ explain.js   复习解析与关系提示（动态生成，不落库）
    │                    ├─ migrate.js   启动幂等创建 practice_* 用户表
    │                    └─ srs.js       SRS 间隔与强度
    └── web/             React + TypeScript + three.js 前端
        └── src/
            ├─ components/PracticeView.tsx   刷题页（试卷库 / 答题 / 结果 / 历史）
            ├─ components/WrongBookView.tsx  错题本（错题 / 划词 / 备份）
            ├─ components/practice/          刷题子组件（PaperLibrary / PracticeMaterial / PracticeQuestions / ResultView）
            └─ three/SkyView.tsx             星空渲染与到期 / 错词标记

## 快速开始

    # 1. 安装依赖（后端 + 前端）
    powershell -ExecutionPolicy Bypass -File setup.ps1

    # 2. 生成词库数据（首次约 10-20 分钟，取决于网络；可重复运行）
    powershell -ExecutionPolicy Bypass -File scripts\run_pipeline.ps1

    # 3. （可选）导入六级真题题库 → data/exam.db（需要本机自备 CET-Practice 包，见题库导入报告）
    python scripts\import_cetpractice.py

    # 4. 启动
    powershell -ExecutionPolicy Bypass -File start.ps1

浏览器打开 http://127.0.0.1:8787 。

启动后端时会自动执行 `server/src/migrate.js`，在 `data/wordvault.db` 里幂等创建 `practice_sessions` / `wrong_book` / `text_marks` 三张用户表，无需手工迁移。

刷题与错题本需要第 3 步导入的 `data/exam.db`（本机数据，**不入 git**）。缺库时后端照常启动，`/api/exam/*` 返回 503，星空 / 复习 / 统计不受影响。学习数据备份与恢复入口在「错题本 → 备份」tab 与「统计」页：导出 JSON，按 merge 或 replace 导入（replace 前会先写安全备份）。

如果不跑 setup.ps1，也可以只做数据部分（管线只需要 numpy + pandas，不需要额外安装）：

    python scripts\pipeline\run_all.py      # 依次跑 6 个步骤，约 25 秒

## 快捷启动与分发（M5）

> 面向「双击即用」的便携启动：根目录 `Start.bat` / `Stop.bat` / `Status.bat`，配置在 `settings.json`，
> 后台进程日志在 `logs\`。完整说明（流程、参数、排障、合规边界）见 [分发与启动](docs/分发与启动.md)。

    Start.bat      # 双击：后台启动后端（隐藏窗口）→ 等 /api/health → 自动打开 http://127.0.0.1:8787/
    Stop.bat       # 双击：按 logs\server.pid 校验命令行后 taskkill /T /F；pid 失效时按端口兜底
    Status.bat     # 双击：查看运行状态 / PID / 端口 / 健康检查 / 版本 / 日志路径

- **依赖**：Node 22.5+（后端用内置 `node:sqlite`）。分发包自带 `runtime\node.exe`，无需安装；源码运行用 PATH 中的 node。
- **配置**：`settings.json` 的 `port` / `host` / `open_browser` / `exam_db` / `exam_audio_root` / `log_keep`；环境变量 `PORT`、`WORDVAULT_ROOT`、`WORDVAULT_DB` 可覆盖。`exam_audio_root` 为空时沿用 `exam.db` 的 `audio_root`。
- **日志**：`logs\server-<时间>.out.log` / `.err.log` 每次启动一份（保留最近 `log_keep` 份），`logs\server.pid` 记录 PID。
- **分发**：`powershell -ExecutionPolicy Bypass -File scripts\make_dist.ps1 -Version 0.5.0 -Verify` 生成默认**代码包**（合规默认：**不含任何第三方数据**——不复制 `wordvault.db` / `exam.db` / 音频）；`-IncludeLocalData` 才复制本机数据库，`-WithAudio` 需配合它使用。**含数据/音频的包只能本机自用，禁止公开分发**。`-Zip` 输出 zip，`-Verify` 对含数据包执行 start → health → stop 运行验证。
- **测试**：`powershell -ExecutionPolicy Bypass -File scripts\verify_launcher.ps1`（2026-12-13 实测 44 PASS / 0 FAIL，全部在 `%TEMP%` 副本上运行，不修改真实库）。

## 数据来源与许可

> ⚠️ **本仓库不含任何第三方数据**（`.gitignore` 已排除 `data/raw/` 与 `data/*.db`）。
> 运行前需自行执行 `scripts/` 下的下载脚本获取。**各数据源有各自的许可证，均不适用本项目的 MIT。**
> 下表列出各项的许可状态，使用前请自行核对原始出处。

| 数据 | 来源 | 用在哪 | 许可（请自行核对原始出处） |
|---|---|---|---|
| 释义 / 音标 / 词性 / 词频 / 词形变化 | ECDICT（770,611 条） | 义项、声音、词形 | 见 ECDICT 仓库（skywind3000/ECDICT） |
| 六级词表 + 词组 | KyleBing/english-vocabulary | 词表底座、搭配 | 见原仓库 |
| 构词分解 | MorphoLex-en | 词根词缀层 | 学术用途，见原出处 |
| 同义 / 反义 / 派生 | WordNet 3.0 | 语义层、形态层 | WordNet License（BSD 风格） |
| 中文词面 | Open Multilingual WordNet 1.4 | 中文反查 | 见 OMW 说明 |
| 音素 | CMUdict | 发音 | BSD 风格 |
| 词向量 | glove-wiki-gigaword-50 | 星空坐标 | 公有领域（GloVe 声明） |
| **中英对照例句** | **Tatoeba**（英文 203 万句 / 中文 8.9 万句） | 中英对照例句 | **CC-BY 2.0 FR，要求署名** |
| 真题语料 | YinsinSirius/CET6-Resources | 真题词频、真题例句 | ⚠️ **第三方转载的历年真题，版权归原考试机构，不属于开源数据** |
| **六级真题题库（刷题）** | **CET-Practice v1.5.0**（`o-Sakurajimamai-o/cet-practice`，第三方参考答案） | 真题刷题模块（**已导入本机 data/exam.db；M2–M4 已接入刷题、错题本与复习联动**） | ⚠️ **不可再分发**：源包明确不授予试题/解析/音频/PDF 再分发许可；仅本机 `data/exam.db` 使用，不随仓库发布 |

CET-Practice 题库的接入约定见 [题库导入报告](docs/题库导入报告.md)：只导入六级 76 套到本机 `data/exam.db`（`.gitignore` 已排除，**不入 git**），答案均为第三方参考答案（2 题有外部修正、152 道写作/翻译无答案），不宣称官方答案；音频为外部目录引用，不复制进仓库。

**语法行为 / 语域与语用 / 概念与指代**三项没有开源数据源，由 scripts/pipeline/gen_dims.py 调用 DeepSeek 生成，前端展示时标注「机器生成」；没有 key 时字段留空，显示「待补充」，不伪造内容。**当前库中这批生成结果对应 2026-09 的旧首期词表：500 个值里有 432 个落在非 lit 词上，现行 500 个 lit 词只重合 68 个**（偏差，见实现说明 §9）。

例句来源有两类（前端可按 `is_machine` 区分）：

- **人工中英对照**（Tatoeba，18,728 条）—— 真实人工翻译；
- **机器翻译**（`examples.is_machine = 1`）—— 用 MyMemory 免费接口给没有译文的英文句补的翻译，
  脚本见 `scripts/pipeline/translate_examples.py`，**可断点续跑**。**当前库中机器译文为 0 条**
  （2026-10-13 的重建早于 M0 数据保护）；2026-12-11 起重建会快照并恢复机器译文，重跑该脚本即可补。

## 许可证

本项目**代码**采用 [MIT](LICENSE)。

**第三方数据不在 MIT 覆盖范围内**，且本仓库不包含它们（见上一节）。
其中 **Tatoeba 采用 CC-BY 2.0 FR，公开使用需署名**；
**历年真题语料版权归原考试机构**，请勿公开再分发。

## 学习机制

- **初始自评**：60 题，按词频分 6 档抽样（**实测偏向第一档**：`bands=[40,20,0,0,0,0,0]`，原因见《实现说明与偏差记录》§11.2）；答对给新词 L2 / strength 0.55，答错给 L0 / strength 0.05 并直接进入复习队列。
  **自评只给新词定级**：已复习过的词（有复习记录或 level>0）自评作答只统计、不写状态，不再覆盖其水平。
  **「按各档正确率回推初始掌握度」尚未实现**（当前按题二值 L2/L0），记为偏差。
- **按词轮次结算**：一个词一次复习出 2–3 题（词义 / 拼写 / 搭配 / 语境），全部答完后调 `POST /api/review/round` **只结算一次**：全对升一级、错多于对退一级；**本轮用过提示或看过答案则 level 不变**（只记 `review_logs.hinted`）。
- **间隔规则表**：1 / 2 / 4 / 7 / 15 / 30 天阶梯；同一词一轮只升一级；到达最高级仍以低频率（30 天）出现。
- **错误类型决定下一轮首题**：拼写错先排拼写、听音错先排听音、义项错先排辨析/语境。`listening` 的 500 条数据保留在 `quiz_items`，但**M4 仍未接入复习**（前端还没有音频题设计；数据保留，见实现说明 §11.2）。
- **每次复习记录**：对错 + 用时 + 错误类型（拼写 / 义项 / 搭配 / 听音 / 语域）。
- 每批 20 个词，做完询问是否继续。
- 进度可导出 CSV（/api/export/csv）或 JSON（/api/export/json），CSV 的 major/minor 两列已修复。

## 使用路径（2026-12-11 可用的界面入口）

推荐动线：**星空 → 刷题 → 错题本 → 复习 → 回星空**。所有入口常驻顶栏，不设打卡/关卡。

- **星空（起点与总览）**：顶栏「标记」在 无 → 到期 → 错词 之间循环，旁边显示两类目标星计数；到期按 `/api/sky` 的 `due` 与当前时间实时判断，错词只覆盖有 `word_id` 的错题（当前是 cloze 答案词）。标记只是在目标星上「加环 + 提亮」，**不改 strength**，亮度仍只由记忆强度决定。点星打开词条面板，可「加入复习」（只改 `due_at`）。
- **刷题（应用与检验）**：顶栏「刷题」→ 试卷库（76 套，可按整卷/题型进入；缺失题型会标注）→ 答题卡与材料双栏，听力音频支持 Range 拖动；cloze 为 15 选 10、matching 按段落、reading 正常作答，写作/翻译只展示参考范文/译文、不评分。作答后 800ms 自动保存，刷新或断线可断点续做，保存冲突（409）会提示并恢复服务端状态；「看答案」会记为 reveal。交卷只判客观题，结果页给出正确率、分题型、逐题解析与答案 provenance（非官方参考答案），并有历史记录。
- **错题本（回流）**：顶栏「错题本」→ 错题 / 划词 / 备份三个 tab。错题按试卷分组，勾选后可重做：同套卷合成一个会话，跨套卷会拆成多个会话逐个打开；答对且未看答案 → 标记「已掌握」（resolved）。划词 tab 列出真题材料里划出的生词，可加入复习、删除、复制导出。备份 tab 导出/导入学习数据，replace 导入前会自动写安全备份。
- **复习（维护记忆）**：到期队列每批 20 词，每题都显示解析（词素拆解 + 同源/近义关系，无数据的词显示「暂无解析」）；答错后本轮结算会返回关系提示，点提示可回星空定位关系词。错词从错题本/词条面板「加入复习」后只改 `due_at`，不碰 level/strength。
- **回星空**：复习/刷题都会更新共享词状态，回到星空即可看到亮度与「到期 / 错词」标记的变化。

## 环境

- Python 3.12：数据管线用 `scripts/run_pipeline.ps1` 自动创建的 uv venv（`.venv`，实测 CPython 3.12.10，numpy + pandas）；题库导入脚本 `import_cetpractice.py` 只用标准库
- Node 22.5+（后端用 Node 内置 node:sqlite，无需原生编译）；实测 Node v24.21.0
- Windows（下载脚本是 PowerShell）；其他平台可手动把数据放进 `data/raw/` 后直接跑管线
- 若你所在网络访问 GitHub 原始文件受限，下载脚本支持走系统代理
- 可选依赖 `opencc-python-reimplemented`（繁简转换）；缺失时管线会跳过转换，不影响运行
