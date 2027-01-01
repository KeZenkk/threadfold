# 参与 Threadfold

请从 `main` 创建任务分支，并向 `main` 提交 PR。内核只改 [modules/fold](modules/fold/)，扩展中心在 `extension-center/`。桌面只有 [VChat 原生主窗](previews/vchat-full/) 一套实现。按[开发说明](docs/native-handoff.md)还原、修改并验证；不要提交完整宿主副本、个人配置、真实对话、密钥或预编译文件。

提交说明请列明改动范围、实际运行的测试与未验证项。更新宿主时说明基线和差异，保留上游署名与许可。模型和外部服务联调用临时档案及合成数据，默认不访问真实账户。
