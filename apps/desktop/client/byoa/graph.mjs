// 将受支持的画布拓扑编译成稳定的阶段序列。未知分支不能退化为顺序执行。
export function compileCanvas(doc, ids = []) {
  const invalid = (msg) => {
    throw Error(msg);
  };
  if (
    !Array.isArray(doc.nodes) ||
    doc.nodes.length > 128 ||
    !Array.isArray(doc.edges)
  )
    invalid("画布格式不正确");
  const nodes = new Map(),
    next = new Map(),
    incoming = new Map();
  for (const n of doc.nodes) {
    if (typeof n.id !== "string" || !n.id || nodes.has(n.id))
      invalid("节点 ID 为空或重复");
    nodes.set(n.id, n);
    next.set(n.id, []);
    incoming.set(n.id, 0);
  }
  for (const e of doc.edges) {
    const a = e.sourceNodeId,
      b = e.targetNodeId;
    if (
      !nodes.has(a) ||
      !nodes.has(b) ||
      e.conditionBranch ||
      e.dataMappings?.length
    )
      invalid("不支持断开的边、条件表达式或字段映射");
    next.get(a).push(nodes.get(b));
    incoming.set(b, incoming.get(b) + 1);
  }
  const starts = doc.nodes.filter((n) => n.type === "start");
  if (starts.length !== 1) invalid("需要一个开始节点");
  const steps = [],
    seen = new Set();
  function visit(n, count = 1) {
    if (!n || seen.has(n.id) || incoming.get(n.id) !== count)
      invalid("存在环路或非结构化分支");
    seen.add(n.id);
  }
  function after(n) {
    if (next.get(n.id).length !== 1) invalid("该节点需要一条出边：" + n.id);
    return next.get(n.id)[0];
  }
  function role(n, parallel) {
    if (
      n.type !== "role" ||
      n.inputBindings?.length ||
      n.inputReferences?.length ||
      n.reworkPolicy ||
      n.workItemPolicy
    )
      invalid("仅支持无额外输入绑定、返工或批处理策略的角色：" + n.id);
    const cfg = Object.hasOwn(doc.byoa ?? {}, n.id) ? doc.byoa[n.id] : "codex";
    const settings = typeof cfg === "string" ? { profile: cfg } : cfg;
    ids.push(n.id);
    steps.push({
      role: n.label,
      prompt: settings.prompt || n.label,
      profile: settings.profile,
      review: settings.review,
      model: settings.model,
      effort: settings.effort,
      confirm: true,
      ...(parallel ? { parallel } : {}),
    });
  }
  let n = starts[0];
  visit(n, 0);
  n = after(n);
  while (n.type !== "end") {
    visit(n);
    if (n.type === "parallel-fork") {
      const branches = next.get(n.id);
      if (branches.length < 2 || branches.length > 4)
        invalid("每组并行仅支持 2–4 个角色");
      let join;
      const group = "fork" + seen.size;
      for (const branch of branches) {
        visit(branch);
        role(branch, group);
        const target = after(branch);
        if (target.type !== "parallel-join" || (join && join !== target))
          invalid("并行角色必须汇入同一汇合节点");
        join = target;
      }
      visit(join, branches.length);
      n = after(join);
    } else {
      role(n);
      n = after(n);
    }
  }
  visit(n);
  if (next.get(n.id).length || seen.size !== nodes.size)
    invalid("存在未连接节点或结束节点出边");
  return steps;
}
