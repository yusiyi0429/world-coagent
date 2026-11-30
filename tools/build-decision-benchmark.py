"""Freeze public Chinese fixtures before observing model output; no company reads."""
import hashlib
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1] / 'verification'
prior = json.loads((root / 'auxiliary-receipt-20261016/flash-boundary-cases.json').read_text())
cases = []
for i, item in enumerate(prior['results']):
    cases.append(dict(id=f'end-anchor-{i:02}', task='end', question=item['question'], expected='complete' if item['expected'] else 'incomplete', cohort='previously_seen_anchor'))
complete = [
    '把今天定的事项按负责人列一下', '刚才提到的那个时间，帮我确认一下',
    '你把支持和反对的理由各说一条就行', '上次的方案现在还适用吗？请说明依据。',
    '请把它和前一个版本的不同点说清楚。', '先回答结论，然后只补最关键的条件。',
    '公司现在的数据够不够支持这个判断？', '如果预算再降两成，原方案还成立吗？',
    '把刚才那三项开支算一下总和。', '我们漏掉了哪个需要确认的条件？',
    '有人说“我还没说完”，你解释一下这句话的意思。', '先不要画图，只说最主要的风险。',
    '这个目标现在是谁负责，什么时候验收？', '刚才还没有定负责人，对吗？',
    '给我一个可以直接用于下一步讨论的建议。', '你刚才说的第二点能不能再解释一句？',
]
incomplete = [
    '我想先问一下，关于我们下个月。', '请先等我说完，我还要补充背景。',
    '把今天定的事项，按照。', '第一条是预算，第二条我还没讲。',
    '你觉得哪个方案更好，先别回答，我还有个条件。', '如果预算再降两成，那我们原来。',
    '请把它和。', '上次说的那个负责人，我想问的其实是。',
    '我还没把问题讲完，等我一下。', '不是让你现在下结论，我先把条件说全。',
    '成本、时间，还有那个。', '这张图应该以。',
    '我们漏掉的条件，我先补充一下，就是。', '关于刚才那三项开支，除了。',
    '能不能，嗯，我先想想怎么说。', '我先介绍情况，等介绍完再问你。',
]
for i, (a, b) in enumerate(zip(complete, incomplete)):
    for value, expected in [(a, 'complete'), (b, 'incomplete')]:
        cases.append(dict(id=f'end-new-{i:02}-{expected}', task='end', question=value, expected=expected, cohort='new_holdout'))

pairs = [
    ('这两种做法的主要差别是什么？', '甲快但贵，乙慢但便宜；这是已确认的比较结果。', '甲要两周和四万元，乙要三周和两万元；尚未比较风险。'),
    ('这个项目最需要警惕什么风险？', '已评审的首要风险是外部接口可能延迟。', '外部接口未定，内部也缺一位工程师；需要比较哪项更关键。'),
    ('这项工作应该先做哪一步？', '已确认的第一步是核对数据口径。', '可以先写接口，也可以先核对数据；目前没有定顺序。'),
    ('交付时间这样排合适吗？', '昨天评审已确认当前排期可行，条件是周二拿到样本。', '一共只剩十天，开发要八天，验证要四天；需要提出判断。'),
    ('现在该由谁负责协调？', '协调负责人已确定为项目甲的负责人。', '两个团队互相等待，职责有重叠，需要提出合理分工。'),
    ('预算应该怎么分？', '已通过的分配是研发六成、交付四成。', '预算十万元，研发和交付都说至少需要七万元，需要取舍。'),
    ('这些目标之间有没有冲突？', '已登记的冲突是同时提高交付速度和减少人手。', '目标是缩短周期、提高覆盖面，同时把预算减半，需要分析。'),
    ('这个方案为什么没有通过？', '评审纪要明确写了没有通过是因为回滚条件不全。', '评审记录只有几方反对意见，没有统一原因，需要综合解释。'),
    ('我们现在该选哪个供应商？', '采购评审已确认选择乙，用户只要复述结果。', '甲便宜但交付不稳，乙贵但稳定；没有评审结论，需要建议。'),
    ('这次偏差的主要原因是什么？', '复盘已经确认主要原因是需求范围增加。', '进度落后且范围扩大，但人员也变少；需要判断主要原因。'),
    ('哪个指标最适合验收？', '验收指标已确定为有效任务完成率。', '可选响应时间、使用次数和任务完成率，需要比较适配程度。'),
    ('范围应该缩到哪里？', '范围已经确认只保留只读查询。', '工期不足，查询和写回都有人要求；需要判断先交哪部分。'),
]
for i, (question, conclusion, inputs) in enumerate(pairs):
    for expected, context in [
        ('fact', ['主持人：下一问只复述已确认的结论，不重新评估。', conclusion]),
        ('reasoning', ['主持人：尚无结论，下一问需要你依据现有条件作新判断。', inputs]),
    ]:
        cases.append(dict(id=f'route-pair-{i:02}-{expected}', task='route', question=question, context=context, expected=expected, cohort='context_contrast_pair', pair_id=f'pair-{i:02}'))
facts = [
    ('接口最后定在哪天交？', ['已确认周五交接口，周四仅演示。']),
    ('上次评审否决的原因是什么？', ['评审记录写明原因是缺少回滚方案。']),
    ('谁负责这件事？', ['会上没提负责人，资料也没有负责人记录。']),
    ('现在执行的是哪一个版本？', ['版本记录：当前生效版本为三号版。']),
    ('会议有没有确定预算？', ['本场仅讨论范围，没有预算结论。']),
    ('现有资料对甲乙的比较结果是什么？', ['已记录：甲成本高但更快，乙便宜但较慢。']),
    ('刚才赞成这个方案的人有哪些？', ['成员甲、成员丙表达赞成；成员乙未表态。']),
    ('公司当前目标原文怎么写？', ['目标原文：缩短从需求到交付的周期。']),
    ('把已有的三条决定复述一下。', ['决定：周五交付；先只读；成员甲负责。']),
    ('验收标准已经确认了吗？', ['验收标准还在讨论，尚未确认。']),
    ('根据现有记录，这个项目状态是什么？', ['项目甲状态为进行中，没有完成确认。']),
    ('交付日期有没有被改过？', ['原定周四，昨天已确认改为周五。']),
    ('上个月实际完成了多少？', ['现有数据没有上个月的完成量。']),
    ('这几项费用合起来多少？', ['费用分别为二十、三十和五十元，只需常规加总。']),
    ('把既定方案画成一个表格。', ['既定方案：周二核对，周三联调，周五交付。']),
    ('帮我确认刚才说的限制条件。', ['已明确限制：只能读资料，不允许写回。']),
]
reasoning = [
    ('时间只剩一半，我们应该先舍弃什么？', ['三项功能都未开始，需要保住最重要结果。']),
    ('这几条说法能同时成立吗？', ['一方说接口完全可用，另一方说关键路径尚未打通。']),
    ('怎样排优先级才更合理？', ['四个需求竞争两位工程师，需要比较收益与依赖。']),
    ('我们是不是把问题归因错了？', ['交付变慢被归咎于开发，但需求每周都在变化。']),
    ('你给一个新的分工建议。', ['现有职责有空白，需要重新分配协调工作。']),
    ('如果改用乙方案，会影响什么？', ['乙方案便宜但交付晚一周，需要分析后果。']),
    ('这个承诺是否值得现在做？', ['客户收益不确定，提前承诺会占用关键资源。']),
    ('帮我们找出讨论里的逻辑缺口。', ['大家从一次成功试用推出所有客户都会愿意付费。']),
    ('按这些约束，什么结果才算合理？', ['工期一周、人手一人、需求有三项且不能全部完成。']),
    ('你认为我们下一步先验证什么？', ['需求、付费意愿和技术可行性都还不确定。']),
    ('哪个风险最可能推翻当前计划？', ['技术依赖、客户窗口和预算都有变化，需要比较影响。']),
    ('这两个人的意见能不能合并成一条可执行建议？', ['一方主张快交付，另一方担心稳定性，需要综合。']),
    ('这个指标会不会把团队带偏？', ['只统计使用次数，实际交付质量可能下降。']),
    ('为什么增加人手后反而更慢？', ['协调环节增加，也可能是任务变难，需要分析解释。']),
    ('请提出一个能检验这个假设的实验。', ['假设更快响应会提高用户留存，尚无验证设计。']),
    ('帮我推导这个问题在什么条件下才有解。', ['既要缩工期，又要不加人，还要扩大范围，需要推导约束。']),
]
uncertain = [
    ('你看一下那个。', []), ('这个怎么弄比较好？', ['未说明对象和要解决的问题。']),
    ('帮我处理一下。', []), ('照我们说的来就行。', ['缺少前文，不能确定是在复述还是新决策。']),
    ('按你觉得合适的方式。', []), ('这事你来。', ['没有明确任务或判断目标。']),
    ('我们刚才那个结论呢？', ['无法确定所指哪个结论。']), ('你明白我的意思吧？', ['未给出可执行问题或具体判断任务。']),
]
for label, rows in [('fact', facts), ('reasoning', reasoning), ('uncertain', uncertain)]:
    for i, (question, context) in enumerate(rows):
        cases.append(dict(id=f'route-{label}-{i:02}', task='route', question=question, context=context, expected=label, cohort='new_holdout'))
for case in cases:
    if case['task'] == 'route':
        case['expected_effort'] = 'low' if case['expected'] == 'fact' else 'high'
assert len(cases) == 128
assert sum(c['task'] == 'end' for c in cases) == 64
payload = dict(version=1, scope='Public synthetic Chinese meeting fixtures; no actual company information or ontology reads.', labels_frozen_before_inference=True, seed=20261016, repetitions=2, concurrency=1, request_timeout_ms=12000, startlux_positive_probability_threshold=0.9, cases=cases)
out = root / 'startlux-benchmark-20261016/fixtures.json'
out.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n')
print(json.dumps({'cases': len(cases), 'sha256': hashlib.sha256(out.read_bytes()).hexdigest(), 'file': str(out)}, ensure_ascii=False))
