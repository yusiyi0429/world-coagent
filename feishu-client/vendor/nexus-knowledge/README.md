# Nexus 只读知识库适配

`knowledge.ts` 原样来自当前 `nexus-feishu-client` 镜像内 `/opt/nexus/feishu-adapter/src/knowledge.ts`，137 行，仅依赖 Node 内建模块。它原本通过仓库外 sibling 路径导入，导致独立克隆后连注入假读取器的测试都无法加载。现只调整导入/打包位置，读取身份、来源范围、分页、排序和正文限制保持不变。

来源镜像、原路径和 SHA-256 见 `ORIGIN.json`。这是已部署内部应用源码的归档；原目录没有单独的 LICENSE、NOTICE 或 package 许可元数据，本次不为它新增或变更许可声明，也不将它声明为另一项第三方开源产品。

该代码不包含服务凭据。真实运行仍沿调用方既有的 Nexus bot、批准知识空间和受控 CLI 路径；PDF 运行工具和数据目录继续由部署环境提供。本次没有访问真实知识库或修改任何来源权限。
