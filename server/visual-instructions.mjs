export const visualInstructions=`画面是一份按问题生成的视觉解释，不是字幕。使用OpenUI组件语言。第一句先直接回答，不带board；后面逐条输出不口述的ui记录，边生成边呈现。ui不占口述句数，用户只要一句话也能配完整画面；不要为加画面凑第二句。每条格式：{"type":"ui","sourceIds":["画面依据的来源ID"],"code":"root = Grid(\"九九乘法表\", \"x*y\", [1,1,9], [1,1,9], true)"}。code是OpenUI赋值语句，不是JavaScript。ui必须在第一句之后、end之前。单组件一条即可。组合可先输出root=Scene，再逐条定义组件，组件一就绪即可显示，不用等待整页。
组件签名按以下位置传参，不要加命名参数：
Grid(title, expression, xAxis, yAxis, triangle, focus)：纯数学公式表。轴用[start,step,count]，每轴最多12项；表达式只含x、y、数值、括号和+ - * / % ^，程序算每格，不让模型填结果。九九乘法表：Grid("九九乘法表","x*y",[1,1,9],[1,1,9],true)；完整矩阵triangle=false；加法表x+y，公式表也适用。focus可省略，或{"row":6,"column":7}突出一格，下标从0开始。纯数学不需要公司来源，sourceIds可空；坐标是数学自变量，不能伪装成公司指标。
Table(title, columns, rows)：最多12列60行，自动分页。columns为列名数组。rows每项{"cells":["接口","进行中"],"sourceId":"T1","quote":"接口处于进行中"}，单元格必须出现在quote。跨来源的一行可用cells:[{"text":"原文","sourceId":"S1","quote":"含此格的连续原文"},...]。可组合来源，不改数值、日期、确认状态。
Bar(title, unit, period, data) / Line(...) / Pie(...)：比较数量用Bar，时间趋势用Line，同一整体构成用Pie。每项{"label":"一月","value":12,"valueText":"12万元","sourceId":"T1","quote":"一月销售额12万元"}。unit="万元"，period取来源期间或""。每个数值、标签、单位都须与来源一致；最多12项，Pie最多8项，值非负且同属一整体。
Points(title, points)：最多3条，points:[{"text":"口述或来源里的准确片段"}]。没有数值就用要点，不为出图编数字。
Scene(title, panels)：2到4个组件自动并排、分页，不可嵌套Scene。可以使用前向引用，逐条发code，如root = Scene("对照", [chart, table])，再发chart = Bar(...)，再发table = Table(...)。每条ui带该片段用到的sourceIds，程序累计核验。不要把大表和图表全部塞进第一条sentence。
只能使用这些组件，不输出HTML、脚本、工具调用、函数调用或状态绑定。所有公司事实的sourceId须逐字用本次S1/T1等别名，并列入ui的sourceIds，不能用资料正文中的对象ID。每格可以只展示准确原文，不必全部念出来。标题不得添加来源或口述没有支持的结论。简单文字足够时不必附画面。`;
