import { describe, expect, it } from 'vitest';
import {
  MAX_MARGIN_COMMENTS,
  buildBaseDraft,
  commentHeight,
  draftCapacityFor,
  parseCommentLines,
  solveMargin,
} from './margin';
import type { MarginComment } from './margin';
import type { Footnote, Page } from './layout';

function mc(
  seq: number,
  anchor: number,
  textLines: string[] | number,
  fixedStart: number | null = null,
): MarginComment {
  const lines = typeof textLines === 'number' ? Array.from({ length: textLines }, (_, i) => `行${i + 1}`) : textLines;
  return { id: `c${seq}`, seq, anchor, textLines: lines, fixedStart };
}

/** 独立穷举：每条批注枚举「不放 / 起始行」，再按序列链校验顺序与不重叠 */
function bruteOptimum(
  comments: MarginComment[],
  C: number,
  L: number,
): { count: number; distance: number } {
  const valid = comments.filter((c) => Number.isInteger(c.anchor) && c.anchor >= 1 && c.anchor <= L);
  const order = [...valid].sort((a, b) => a.anchor - b.anchor || a.seq - b.seq);
  const h = (c: MarginComment) => Math.max(1, c.textLines.filter((l) => l.trim()).length);
  let best: { count: number; distance: number } | null = null;
  const starts = new Array<number>(order.length).fill(0);

  const evaluate = () => {
    let prevEnd = -Infinity;
    let count = 0;
    let distance = 0;
    for (let k = 0; k < order.length; k++) {
      const s = starts[k];
      if (s === 0) continue;
      const c = order[k];
      const hk = h(c);
      if (s < 1 || s + hk - 1 > C) return;
      if (s < prevEnd + 1) return; // 与上一条已放批注重叠或乱序
      prevEnd = s + hk - 1;
      count++;
      distance += Math.abs(s - c.anchor);
    }
    if (!best || count > best.count || (count === best.count && distance < best.distance)) {
      best = { count, distance };
    }
  };

  const rec = (k: number) => {
    if (k === order.length) {
      evaluate();
      return;
    }
    const c = order[k];
    const hk = h(c);
    if (c.fixedStart === null) {
      starts[k] = 0;
      rec(k + 1);
      for (let s = 1; s + hk - 1 <= C; s++) {
        starts[k] = s;
        rec(k + 1);
      }
    } else {
      starts[k] = c.fixedStart;
      rec(k + 1);
    }
  };
  rec(0);
  return best ?? { count: 0, distance: 0 };
}

describe('旁栏摆放核心', () => {
  it('常量与文本解析符合登记规则', () => {
    expect(MAX_MARGIN_COMMENTS).toBe(12);
    expect(draftCapacityFor(12)).toBe(12);
    expect(draftCapacityFor(200)).toBe(80);
    expect(draftCapacityFor(0)).toBe(1);
    expect(parseCommentLines('  第一行 \n\n 第二行\n')).toEqual(['第一行', '第二行']);
    expect(commentHeight(mc(0, 1, ['a', '', '  ']))).toBe(1);
    expect(commentHeight(mc(0, 1, ['a', 'b']))).toBe(2);
  });

  it('单条批注贴所指行摆放，距离为 0', () => {
    const sol = solveMargin([mc(0, 5, 2)], { capacity: 12, lineCount: 11 });
    expect(sol.feasible).toBe(true);
    expect(sol.placedCount).toBe(1);
    const p = sol.placements[0];
    expect(p.start).toBe(5);
    expect(p.end).toBe(6);
    expect(sol.totalDistance).toBe(0);
    expect(sol.unplacedIds).toEqual([]);
  });

  it('登记顺序与所指顺序无关：按 (anchor, seq) 重排，同所指按登记顺序', () => {
    // 先登记的指第 10 行，后登记的两条同指第 2 行
    const sol = solveMargin([mc(0, 10, 1), mc(1, 2, 1), mc(2, 2, 1)], {
      capacity: 12,
      lineCount: 11,
    });
    expect(sol.feasible).toBe(true);
    expect(sol.totalDistance).toBe(1); // [1,2] 与 [2,3] 两种贴法距离和都是 1
    const byId = new Map(sol.placements.map((p) => [p.commentId, p]));
    // 确定性字典序兜底取更靠上的贴法：同指第 2 行的两条按登记顺序占第 1、2 行
    expect(byId.get('c1')!.start).toBe(1);
    expect(byId.get('c2')!.start).toBe(2);
    expect(byId.get('c0')!.start).toBe(10); // 指 10 无竞争，距离 0
    // 行区间互不重叠且顺序自上而下
    const starts = sol.placements.filter((p) => p.placed).sort((a, b) => a.start - b.start);
    expect(starts.map((p) => p.commentId)).toEqual(['c1', 'c2', 'c0']);
  });

  it('旁栏挤满：12 条单行批注占满 12 行，最后两条同指第 11 行', () => {
    const comments: MarginComment[] = [];
    for (let a = 1; a <= 11; a++) comments.push(mc(a - 1, a, 1));
    comments.push(mc(11, 11, 1)); // 与第 11 条同所指，登记在后
    const sol = solveMargin(comments, { capacity: 12, lineCount: 11 });
    expect(sol.feasible).toBe(true);
    expect(sol.placedCount).toBe(12);
    expect(sol.unplacedIds).toEqual([]);
    const starts = sol.placements
      .slice()
      .sort((a, b) => a.seq - b.seq)
      .map((p) => p.start);
    // 序列键顺序即 seq0..seq10(anchor1..11) + seq11(anchor11)，12 条 h1 只能 1..12
    expect(starts).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    // 只有最后一条起始 12 与所指 11 距离 1
    expect(sol.totalDistance).toBe(1);
  });

  it('容量不足时尽可能多放，放不下的进 unplacedIds', () => {
    // 5 条各 2 行 = 10 行总量，容量 6，顺序链下最多放 3 条（6 行）
    const comments = [mc(0, 1, 2), mc(1, 3, 2), mc(2, 5, 2), mc(3, 7, 2), mc(4, 9, 2)];
    const sol = solveMargin(comments, { capacity: 6, lineCount: 10 });
    expect(sol.feasible).toBe(true);
    expect(sol.placedCount).toBe(3);
    expect(sol.unplacedIds).toHaveLength(2);
    for (const p of sol.placements) {
      if (p.placed) expect(p.end).toBeLessThanOrEqual(6);
    }
  });

  it('数量相同取距离和最小：对称位置选更近者', () => {
    // h=1, anchor=5, C=12：start=4 或 6 距离都是 1? 不，|s-5|；start=5 距离 0
    const sol = solveMargin([mc(0, 5, 1)], { capacity: 12, lineCount: 11 });
    expect(sol.placements[0].start).toBe(5);
    // 受顺序链约束时，起点被前面的批注顶住，DP 选距离最优
    const chain = [mc(0, 1, 1), mc(1, 2, 1), mc(2, 9, 1)];
    const sol2 = solveMargin(chain, { capacity: 12, lineCount: 11 });
    const byId = new Map(sol2.placements.map((p) => [p.commentId, p]));
    expect(byId.get('c0')!.start).toBe(1);
    expect(byId.get('c1')!.start).toBe(2);
    // c2 理想 9，链允许 3..12，选 9
    expect(byId.get('c2')!.start).toBe(9);
  });

  it('固定批注留在指定原位，自动批注绕开它', () => {
    const comments = [
      mc(0, 1, 1, 2), // 固定在第 2 行（所指 1）
      mc(1, 2, 1),
      mc(2, 3, 1),
    ];
    const sol = solveMargin(comments, { capacity: 6, lineCount: 3 });
    expect(sol.feasible).toBe(true);
    const byId = new Map(sol.placements.map((p) => [p.commentId, p]));
    expect(byId.get('c0')!.start).toBe(2);
    expect(byId.get('c0')!.fixed).toBe(true);
    // c1 所指 2、序列在固定条之后（anchor 2 > 1），必须排在第 2 行之后 → 最早 3
    expect(byId.get('c1')!.start).toBe(3);
    expect(byId.get('c2')!.start).toBe(4);
  });

  it('固定批注越界返回 out-of-bounds 冲突且 feasible=false', () => {
    const comments = [mc(0, 11, 4, 10)]; // 10+4-1=13 > 12
    const sol = solveMargin(comments, { capacity: 12, lineCount: 11 });
    expect(sol.feasible).toBe(false);
    expect(sol.conflicts).toHaveLength(1);
    expect(sol.conflicts[0].kind).toBe('out-of-bounds');
    expect(sol.conflicts[0].message).toContain('超出旁栏容量 12');
    expect(sol.conflicts[0].message).toContain('第 1 条');
  });

  it('两条固定批注重叠返回 overlap 冲突', () => {
    const comments = [mc(0, 1, 2, 1), mc(1, 3, 2, 2)]; // [1,2] 与 [2,3] 在第 2 行重叠
    const sol = solveMargin(comments, { capacity: 10, lineCount: 5 });
    expect(sol.feasible).toBe(false);
    expect(sol.conflicts.some((c) => c.kind === 'overlap')).toBe(true);
    expect(sol.conflicts.find((c) => c.kind === 'overlap')?.message).toContain('重叠');
  });

  it('固定批注顺序颠倒返回 order 冲突（不重叠也算乱序）', () => {
    // c0 所指 1 固定在第 10 行；c1 所指 2 固定在第 2 行：区间不重叠但顺序反了
    const comments = [mc(0, 1, 1, 10), mc(1, 2, 1, 2)];
    const sol = solveMargin(comments, { capacity: 12, lineCount: 11 });
    expect(sol.feasible).toBe(false);
    const orderConflict = sol.conflicts.find((c) => c.kind === 'order');
    expect(orderConflict).toBeTruthy();
    expect(orderConflict?.message).toContain('从上到下');
  });

  it('挤满后把末条固定批注改长 → 越界冲突（题目规定的实测场景模型）', () => {
    const comments: MarginComment[] = [];
    for (let a = 1; a <= 11; a++) comments.push(mc(a - 1, a, 1));
    const last = mc(11, 11, 1, 12); // 第 12 条固定在 12，占 1 行，栏刚好挤满
    comments.push(last);
    const before = solveMargin(comments, { capacity: 12, lineCount: 11 });
    expect(before.feasible).toBe(true);
    expect(before.placedCount).toBe(12);

    // 把固定批注改长到 4 行（模拟「改长固定批注」），起始仍为 12
    const lengthened = comments.map((c) =>
      c.id === 'c11' ? { ...c, textLines: ['长一', '长二', '长三', '长四'] } : c,
    );
    const after = solveMargin(lengthened, { capacity: 12, lineCount: 11 });
    expect(after.feasible).toBe(false);
    expect(after.conflicts[0].kind).toBe('out-of-bounds');
    expect(after.conflicts[0].message).toContain('占到第 15 行');

    // 解除固定后：11 条单行 + 1 条 4 行共 15 行 > 12，最优只放 11 条，长批注列栏外
    const unfixed = lengthened.map((c) => (c.id === 'c11' ? { ...c, fixedStart: null } : c));
    const recovered = solveMargin(unfixed, { capacity: 12, lineCount: 11 });
    expect(recovered.feasible).toBe(true);
    expect(recovered.placedCount).toBe(11);
    expect(recovered.unplacedIds).toContain('c11');
  });

  it('所指行号超出底稿范围记 issue 且该批注列栏外', () => {
    const sol = solveMargin([mc(0, 99, 1), mc(1, 2, 1)], { capacity: 12, lineCount: 5 });
    expect(sol.issues).toHaveLength(1);
    expect(sol.issues[0].message).toContain('超出底稿 1–5 行');
    expect(sol.unplacedIds).toContain('c0');
    expect(sol.placedIds).toEqual(['c1']);
  });

  it('buildBaseDraft 连续编号正文与脚注行', () => {
    const page = {
      number: 2,
      startsWithParagraph: '3',
      body: [
        { paragraphId: 'p-3', number: '3', lines: ['正文甲', '正文乙'], footnoteRefs: [], overflow: false },
      ],
      footnoteIds: ['n1', 'n2'],
      sharedFootnoteIds: [],
      bodyLines: 2,
      footnoteLines: 3,
      totalLines: 5,
      keepsLegacyStart: false,
      overflows: false,
    } as unknown as Page;
    const footnotes: Footnote[] = [
      { id: 'n1', lines: ['注一', '注二'] },
      { id: 'n2', lines: ['注三'] },
    ];
    const draft = buildBaseDraft(page, footnotes, 12, 123);
    expect(draft.capacity).toBe(12);
    expect(draft.sourcePage).toBe(2);
    expect(draft.lines.map((l) => l.no)).toEqual([1, 2, 3, 4, 5]);
    expect(draft.lines.map((l) => l.kind)).toEqual(['body', 'body', 'note', 'note', 'note']);
    expect(draft.lines[2]).toMatchObject({ owner: 'n1', text: '注一' });
    expect(draft.lines[4]).toMatchObject({ owner: 'n2', text: '注三' });
  });

  it('求解结果与穷举最优在随机小例上一致（含随机固定行）', () => {
    let seed = 20261201;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let trial = 0; trial < 300; trial++) {
      const C = 4 + Math.floor(rand() * 6); // 4..9
      const L = C; // 底稿行数不超过容量
      const n = 1 + Math.floor(rand() * 6);
      const comments: MarginComment[] = [];
      for (let i = 0; i < n; i++) {
        const h = 1 + Math.floor(rand() * 3);
        const anchor = 1 + Math.floor(rand() * L);
        const useFixed = rand() < 0.35;
        let fixed: number | null = null;
        if (useFixed) fixed = 1 + Math.floor(rand() * (C + 1)); // 可能故意越界
        comments.push(mc(i, anchor, h, fixed));
      }
      const sol = solveMargin(comments, { capacity: C, lineCount: L });
      const fixedHardConflict = sol.conflicts.length > 0;
      if (fixedHardConflict) {
        expect(sol.feasible).toBe(false);
        continue;
      }
      const oracle = bruteOptimum(comments, C, L);
      expect({ count: sol.placedCount, distance: sol.totalDistance }).toEqual(oracle);
      // 结构校验：不重叠、顺序、不越界
      const placed = sol.placements.filter((p) => p.placed).sort((a, b) => a.start - b.start);
      for (const p of placed) {
        expect(p.start).toBeGreaterThanOrEqual(1);
        expect(p.end).toBeLessThanOrEqual(C);
      }
      for (let i = 1; i < placed.length; i++) {
        expect(placed[i].start).toBeGreaterThanOrEqual(placed[i - 1].end + 1);
      }
      // 固定批注位置必须原样保留
      for (const c of comments) {
        if (c.fixedStart !== null) {
          const p = sol.placements.find((x) => x.commentId === c.id)!;
          expect(p.placed).toBe(true);
          expect(p.start).toBe(c.fixedStart);
        }
      }
    }
  });
});
