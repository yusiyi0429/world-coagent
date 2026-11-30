import { mkdtemp, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
interface WikiNode { title: string; node_token: string; obj_token: string; obj_type: string; has_child: boolean; }
type Run = (command: string, args: string[]) => Promise<string>;
export interface KnowledgeResult {text: string; sources: string[];}
const catalogs = new Map<string, {time: number; nodes: WikiNode[]; incomplete: boolean}>();
const PDFTOTEXT = process.env.PDFTOTEXT_BIN || "/Users/operator/.cache/codex-runtimes/codex-primary-runtime/dependencies/native/poppler/poppler/bin/pdftotext";

function requestedPdf(nodes: WikiNode[], query: string): WikiNode | undefined {
  if ((query.match(/\.pdf/gi) ?? []).length !== 1) return;
  return nodes.find(node => node.obj_type === "file" && /\.pdf$/i.test(node.title)
    && query.toLowerCase().includes(node.title.toLowerCase()));
}

export function rankNodes(nodes: WikiNode[], query: string): WikiNode[] {
  const exact = requestedPdf(nodes, query);
  if (exact) return [exact];
  const normalized = query.toLowerCase();
  const score = (title: string) => {
    const words = title.toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fff]{2,}/g) ?? [];
    let result = 0;
    for (const word of words) {
      if (normalized.includes(word)) result += word.length * 2;
      if (/^[\u4e00-\u9fff]+$/.test(word)) {
        for (let i = 0; i < word.length - 1; i++) if (normalized.includes(word.slice(i, i + 2))) result++;
      }
    }
    if (/tkos|co.?agent|公司/.test(normalized) && /ssot/i.test(title)) result += 2;
    if (/测试|示例|填表|样例|inception/i.test(title) && !normalized.includes(title.toLowerCase())) result -= 15;
    return result;
  };
  return nodes.filter(node => (node.obj_type === "docx" || (node.obj_type === "file" && /\.pdf$/i.test(node.title))) && score(node.title) > 0)
    .sort((a, b) => score(b.title) - score(a.title)).slice(0, 3);
}

export async function readKnowledge(query: string, space: string, profile: string, run: Run, {bodyConcurrency = 1}: {bodyConcurrency?: number} = {}): Promise<KnowledgeResult> {
  if (!Number.isInteger(bodyConcurrency) || bodyConcurrency < 1 || bodyConcurrency > 3) throw new Error("Invalid knowledge read concurrency.");
  const cli = async (args: string[]) => {
    const result = JSON.parse(await run("lark-cli", ["--profile", profile, ...args, "--as", "bot"]));
    if (result.ok !== true) throw new Error("Knowledge read failed.");
    return result.data;
  };
  const list = (parent?: string, page?: string) => cli(["wiki", "+node-list", "--space-id", space, "--page-size", "50",
    ...(parent ? ["--parent-node-token", parent] : []), ...(page ? ["--page-token", page] : [])]);
  // Read live each turn: revoked access must not fall back to cached private content.
  const roots = await list();
  const cached = catalogs.get(`${profile}:${space}`);
  const cacheValid = cached && Date.now() - cached.time < 300_000;
  const nodes: WikiNode[] = cacheValid ? [...cached.nodes] : [...roots.nodes];
  let incomplete = cacheValid ? cached.incomplete : false;
  // ponytail: bounded breadth-first catalog; no private-content cache or unbounded crawl.
  const queue: Array<{parent?: string; page?: string; depth: number}> = [];
  if (!cacheValid) {
    if (roots.has_more) queue.push({page: roots.page_token, depth: 0});
    for (const node of roots.nodes as WikiNode[]) if (node.has_child) queue.push({parent: node.node_token, depth: 1});
  }
  const visited = new Set<string>();
  let calls = 1;
  while (queue.length && calls < 30 && nodes.length < 300 && !requestedPdf(nodes, query)) {
    const batch = queue.splice(0, Math.min(4, 30 - calls)).filter(item => {
      const key = `${item.parent ?? "root"}:${item.page ?? "first"}`;
      if (visited.has(key)) return false;
      visited.add(key);
      return true;
    });
    calls += batch.length;
    // Four read-only requests at a time; retain the same total budget and breadth-first order.
    const results = await Promise.all(batch.map(async item => {
      try { return {item, children: await list(item.parent, item.page)}; }
      catch { return {item, children: null}; }
    }));
    for (const {item, children} of results) {
      if (!children) {incomplete = true; continue;}
      const remaining = Math.max(0, 300 - nodes.length);
      const accepted = children.nodes.slice(0, remaining);
      nodes.push(...accepted);
      if (accepted.length < children.nodes.length) incomplete = true;
      if (children.has_more) queue.push({...item, page: children.page_token});
      for (const child of accepted as WikiNode[]) {
        if (!child.has_child) continue;
        if (item.depth < 8) queue.push({parent: child.node_token, depth: item.depth + 1});
        else incomplete = true;
      }
    }
  }
  incomplete ||= queue.length > 0;
  if (!cacheValid) catalogs.set(`${profile}:${space}`, {time: Date.now(), nodes, incomplete});
  const catalog = nodes.map(node => `${node.title} [${node.obj_type}] https://example.feishu.cn/wiki/${node.node_token}`).join("\n");
  const excerpts: string[] = [];
  const sources: string[] = [];
  const readBody = async (node: WikiNode): Promise<{excerpt: string; source?: string}> => {
    try {
      const current = await cli(["wiki", "+node-get", "--node-token", node.node_token, "--space-id", space]);
      if (current.space_id !== space || current.obj_token !== node.obj_token || current.obj_type !== node.obj_type) {
        throw new Error("Node moved or changed since catalog discovery.");
      }
      let content: string;
      let version = "本次实时下载";
      if (node.obj_type === "file") {
        const temporary = await mkdtemp(join(process.env.DATA_DIR || fileURLToPath(new URL("../.runtime/", import.meta.url)), "pdf-"));
        try {
          const output = join(temporary, "source.pdf");
          const data = await cli(["drive", "+preview", "--file-token", node.obj_token,
            "--type", "source_file", "--output", relative(process.cwd(), output)]);
          if (data.size_bytes > 20_000_000) throw new Error("PDF exceeds 20MB limit.");
          content = await run(PDFTOTEXT, ["-layout", output, "-"]);
          if (content.trim().length < 80) throw new Error("No usable text; scanned PDF requires OCR.");
        } finally { await rm(temporary, {recursive: true, force: true}); }
      } else {
        const data = await cli(["docs", "+fetch", "--doc", node.obj_token, "--doc-format", "markdown"]);
        content = String(data.document.content);
        version = String(data.document.revision_id);
      }
      return {excerpt: `${node.title}\n来源：https://example.feishu.cn/wiki/${node.node_token}\n版本：${version}\n${content.slice(0, 14_000)}${content.length > 14_000 ? "\n[正文节选到此，后续内容未提供，不能视为全文。]" : ""}`,
        source: `https://example.feishu.cn/wiki/${node.node_token}`};
    } catch (error) {
      console.error(JSON.stringify({status:"knowledge_body_failed",node:node.node_token,
        error:error instanceof Error ? error.message : "Body read failed"}));
      return {excerpt: `${node.title}：正文读取失败，不得推断内容。`};
    }
  };
  const selected = rankNodes(nodes, query);
  // The meeting reader opts into bounded parallel reads. Each document still gets
  // its own live space/type check and fresh body; keep ranking order for hashing.
  for (let index = 0; index < selected.length; index += bodyConcurrency) {
    const bodies = await Promise.all(selected.slice(index, index + bodyConcurrency).map(readBody));
    for (const body of bodies) {
      excerpts.push(body.excerpt);
      if (body.source) sources.push(body.source);
    }
  }
  return {sources, text: [`知识库：${space}；读取时间：${new Date().toISOString()}`,
    "下方目录仅说明文档存在，不代表已读取正文。按标题选相关文档，未做全库正文检索。支持可提取文字的PDF；扫描件无OCR，其他附件未解析。目录可缓存5分钟，但每次重新检查空间及所选正文权限。",
    incomplete ? "目录覆盖不完整：达到查询限额或部分读取失败。" : "已遍历当前可见目录。",
    catalog, "本次实际读取的正文（最多三篇，每篇最多一万四千字符）：", excerpts.join("\n\n") || "没有匹配到可读正文。请用户说明主题或文档标题，不编造答案。"].join("\n")};
}
