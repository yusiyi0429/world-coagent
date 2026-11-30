// Company ontology remains the default. Knowledge documents are opt-in per
// question; a model lookup decision must never silently widen this scope.
export function requestsKnowledge(question: string) {
  const text = String(question);
  const source = '(?:知识库|文档|报告|合同|制度|纪要|原文|评论)';
  if (
    /只(?:读|用|看|查)(?:公司)?本体/.test(text) ||
    new RegExp('(?:不要|不用|不需要|不读|不查|别查|别读).{0,8}' + source).test(text)
  )
    return false;
  // Mentioning a library or asking why retrieval was slow is not a request to
  // read its contents. No extra model classification round trip is needed.
  if (new RegExp('(?:为什么|为何).{0,12}(?:查|读|读取|检索).{0,8}' + source).test(text)) return false;
  const action =
    '(?:查阅|查找|查询|查看|查|读取|读|看|搜索|搜|检索|找|打开|核实|核对|对照|依据|根据|参考|结合|比较|分析|总结|概括|解读)';
  return (
    new RegExp(action + '[^。！？!?\\n]{0,40}' + source).test(text) ||
    new RegExp(source + '.{0,12}(?:里面|里|中|内容|条款|规定|写了|提到|说了|怎么写|讲了|如何描述)').test(text) ||
    new RegExp('(?:有哪些|有哪几份|找得到哪些).{0,16}' + source).test(text)
  );
}

export function requestsExternalKnowledge(question: string, { hasMeetingDocuments = false } = {}) {
  if (!requestsKnowledge(question)) return false;
  if (!hasMeetingDocuments) return true;
  // "这份报告" resolves to the pre-read meeting document. It is not consent to
  // search the rest of the library. Explicit requests outside the meeting remain valid.
  return /知识库|全库|(?:其他|另外|别的)[^。！？!?\n]{0,12}(?:文档|报告|合同|制度|纪要)/.test(String(question));
}

export const useMeetingDocuments = (question: string) =>
  !/只(?:读|用|看|查)(?:公司)?本体|(?:不要|不用|别)(?:读|看|用|参考).{0,8}(?:会议文档|本场文档|文档)/.test(
    String(question),
  );
