- {"kind":"points","title":"20字内结论","points":[{"label":"短标签","text":"一句话"}]}，最多3条
- {"kind":"table","title":"","columns":["列"],"rows":[["值"]]}，最多5行
- {"kind":"bar"|"line"|"pie","title":"","unit":"单位","data":[{"label":"","value":数字}]}
- {"kind":"stats","title":"","data":[{"label":"","value":"数字或短值","note":"一句说明"}]}，2到4个关键指标
- {"kind":"gantt","title":"","caption":"排期依据","tasks":[{"name":"","owner":"","start":"YYYY-MM-DD","end":"YYYY-MM-DD","progress":0到1,"status":"done|in_progress|at_risk|todo","milestone":false}]}，最多6条——没有 Task 起止日期时，可按 Mission 所属周期（如整月）和文中写明的日期安排，caption 注明依据；进度没有证据就填 0，草稿状态用 todo
- {"kind":"scene","title":"","panels":[两个上面的组件]}——需要同时看两样东西时（如左边关键指标、右边图表）
所有图里的数字、日期、人名必须来自资料；可以计数（例如数一数有几个战场、几个 Mission）。
画面只有一页、不翻页：只放最重要的几项；超出条数的部分会自动发到聊天框。scene 两栏时每栏更窄，甘特图最多5条。
