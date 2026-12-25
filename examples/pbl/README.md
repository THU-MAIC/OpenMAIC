# 最小 PBL 课程包

`future-self-lite/` 是独立编写的 Python 项目，不依赖内置项目或静态注册。
它包含一个留言函数、一个采用完整七环节的任务里程碑和 `skeleton/skills/docs/tests` 四类资源。
初始函数留空，学习者完成实现后，评测会检查中文、英文和空名字三种输入。

在仓库根目录运行：

```sh
node scripts/build-pbl-example.mjs
# 或指定 ZIP 输出位置
node scripts/build-pbl-example.mjs /tmp/course.maic.zip
```

在首页通过“导入课堂”选择生成的 `dist/future-self-lite.maic.zip`。
打包脚本根据资源计算文件索引和内容哈希，生成课程 manifest 和场景引用：

```text
future-self-lite.maic.zip
├── manifest.json
└── pbl/<内容哈希>/
    ├── project.json
    ├── skeleton/
    │   ├── PLAN.md
    │   └── src/main.py
    ├── skills/
    │   ├── SKILL.md
    │   ├── A-intro.md
    │   ├── A-decisions.md
    │   ├── A-plan.md
    │   ├── A-recap.md
    │   └── A-implement.md
    ├── docs/brief.md
    └── tests/
        ├── check.py
        └── message.json
```

本例没有媒体资源，因而不生成 `media/`。项目名称保存在 `project.json`
和 manifest 中，目录使用内容哈希。修改源文件后重新运行脚本会更新索引和引用。
`tests/` 由评测运行器临时提供，不会复制到学习者的工作区。
导入只保存资源；实际学习需要服务端配置模型和共享沙箱。

## How the model receives teaching guidance

In `project.json`, each `teaching` entry binds a stage to an `entrypoint` (here, `skills/SKILL.md`), an ordered list of `sections` such as `A-intro.md`, and reference documents such as `docs/brief.md`. At the start of a turn the host includes the platform stage skill, followed by the course entrypoint once and each section in its declared order. The model receives the guidance directly.

Describe what to teach in the course guidance. The host owns the stage transitions. When the learner chooses to continue from planning or implementation, it checks the saved work. Keep tool names, interface placement, progression commands and exit conditions out of the course guidance. See [Writing guidance for a course package](../../lib/pbl/v3/TEACHING-HARNESS.md#writing-guidance-for-a-course-package).

Some existing sample guidance still mentions tools and completion conditions. The host rules govern those steps.

## 验证

```sh
PBL_PACKAGE_TOOLCHAINS=1 pnpm exec vitest run tests/pbl/v3/minimal-project-package.test.ts
```

测试会实际打包、读取并校验这 12 个源文件，检查教学材料绑定，并使用本机
Python 执行平台评测运行器：初始代码失败，临时工作区中补全函数后通过。
源文件中的初始代码保持未完成状态。


浏览器工作台流程由独立回归测试覆盖；此示例当前资源结构的打包与执行验证以上述测试为准。
这些验证没有调用真实模型或云沙箱。
