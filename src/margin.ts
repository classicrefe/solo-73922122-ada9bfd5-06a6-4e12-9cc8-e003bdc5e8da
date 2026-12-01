/**
 * 旁栏批注摆放核心（纯函数，无 DOM 依赖）。
 *
 * 校对员从试排中选一张未超限的页作「底稿」：底稿的正文行与页底脚注行
 * 统一连续编号（1..L），旁栏沿用底稿的每页行数上限 C（最多 80 行），
 * 旁栏第 r 行与底稿第 r 行在同一行网格上对齐。
 *
 * 每条批注包含校对员填的「所指行号」a 与已断好的批注文字（每行一条，
 * 行数 h 即整条占用的网格行数），最多登记 MAX_MARGIN_COMMENTS 条。
 *
 * 摆放规则（题目约定）：
 * 1. 整条摆放，不得重叠；
 * 2. 按所指行从上到下排；所指行相同按登记顺序（seq）；
 *    即按 (anchor, seq) 排序后，相邻已放批注的行区间必须首尾相接不重叠；
 * 3. 尽可能多放（已登记批注中放入栏内的数量最大）；
 * 4. 数量相同时，让各批注「起始行 s 与所指行 a 的距离 |s-a|」之和最小；
 * 5. 放不下的批注由调用方列在旁栏下方；
 * 6. 批注可指定固定起始行；固定批注必须留在原位。固定批注越界、与其它
 *    固定批注重叠或相对顺序乱序时，solveMargin 返回 conflicts 且
 *    feasible=false，调用方应提示原因并沿用上次有效排法（原文与排法照留）。
 */

import type { Footnote, Page } from './layout';

export const MAX_MARGIN_COMMENTS = 12;
/** 页容量（旁栏行数上限）硬顶 */
export const MAX_DRAFT_CAPACITY = 80;

export type DraftLineKind = 'body' | 'note';

export interface DraftLine {
  /** 底稿统一行号，1 起 */
  no: number;
  kind: DraftLineKind;
  /** 正文为段号，脚注为脚注号 */
  owner: string;
  text: string;
}

export interface BaseDraft {
  id: string;
  /** 来源试排页码（选底稿那一刻的页码） */
  sourcePage: number;
  sourceStartsWith: string;
  /** 旁栏行数上限 C（沿用试排每页上限，封顶 80） */
  capacity: number;
  /** 快照行：正文行在前，页底脚注行在后，编号连续 */
  lines: DraftLine[];
  createdAt: number;
}

export interface MarginComment {
  id: string;
  /** 登记顺序，0 起，只增不复用 */
  seq: number;
  /** 所指底稿行号（1..lineCount） */
  anchor: number;
  /** 已断好的批注文字，一个元素一行 */
  textLines: string[];
  /** 固定起始行（1 起）；null 表示自动摆放 */
  fixedStart: number | null;
}

export type MarginConflictKind = 'out-of-bounds' | 'overlap' | 'order';

export interface MarginConflict {
  kind: MarginConflictKind;
  commentId: string;
  /** 登记序号（seq+1），用于界面定位 */
  seqLabel: number;
  message: string;
  relatedCommentId?: string;
  relatedSeqLabel?: number;
}

export interface MarginIssue {
  kind: 'bad-anchor';
  commentId: string;
  seqLabel: number;
  message: string;
}

export interface MarginPlacement {
  commentId: string;
  seq: number;
  anchor: number;
  height: number;
  /** 分配到的起始行（1 起）；未放入时为 0 */
  start: number;
  /** 结束行 = start + height - 1；未放入时为 0 */
  end: number;
  fixed: boolean;
  placed: boolean;
}

export interface MarginSolution {
  /** 固定批注是否全部合法且存在可应用排法；false 时调用方应沿用旧排法 */
  feasible: boolean;
  capacity: number;
  lineCount: number;
  /** 按登记顺序（seq）排列的全部批注摆位 */
  placements: MarginPlacement[];
  placedIds: string[];
  unplacedIds: string[];
  conflicts: MarginConflict[];
  /** 锚点越界等软问题（不冻结排法，相关批注列栏外） */
  issues: MarginIssue[];
  placedCount: number;
  /** 已放批注的 Σ|start-anchor| */
  totalDistance: number;
}

/** 批注整条占用的行数：至少 1 行 */
export function commentHeight(comment: MarginComment): number {
  const h = comment.textLines.filter((line) => line.trim().length > 0).length;
  return Math.max(1, h);
}

/** 把批注文本框内容拆成已断好的行（换行分行，去首尾空白与空行） */
export function parseCommentLines(text: string): string[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** 底稿容量：沿用试排每页行数上限，但最多 80 行 */
export function draftCapacityFor(linesPerPage: number): number {
  const n = Math.floor(Number(linesPerPage));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_DRAFT_CAPACITY, n);
}

/** 该试排页能否作底稿：本身未超限，且总行数不超过 80 的容量硬顶 */
export function pageCanBeDraft(page: Page): boolean {
  return !page.overflows && page.totalLines > 0 && page.totalLines <= MAX_DRAFT_CAPACITY;
}

/** 从某一试排页快照构建底稿（正文行 + 页底脚注行连续编号） */
export function buildBaseDraft(
  page: Page,
  footnotes: readonly Footnote[],
  capacity: number,
  now: number = Date.now(),
): BaseDraft {
  const byId = new Map<string, Footnote>();
  for (const fn of footnotes) byId.set(fn.id.trim(), fn);

  const lines: DraftLine[] = [];
  let no = 0;
  for (const block of page.body) {
    for (const raw of block.lines) {
      const text = raw.trim();
      if (!text) continue;
      lines.push({ no: ++no, kind: 'body', owner: block.number.trim(), text });
    }
  }
  for (const id of page.footnoteIds) {
    const noteId = id.trim();
    const note = byId.get(noteId);
    const noteLines = note
      ? note.lines.map((line) => line.trim()).filter((line) => line.length > 0)
      : [];
    if (noteLines.length === 0) {
      lines.push({
        no: ++no,
        kind: 'note',
        owner: noteId,
        text: '（脚注表中没有这一条）',
      });
    } else {
      for (const text of noteLines) {
        lines.push({ no: ++no, kind: 'note', owner: noteId, text });
      }
    }
  }

  return {
    id: `draft-p${page.number}-${now}`,
    sourcePage: page.number,
    sourceStartsWith: page.startsWithParagraph,
    capacity: Math.max(1, Math.min(MAX_DRAFT_CAPACITY, Math.floor(capacity) || 1)),
    lines,
    createdAt: now,
  };
}

interface ChainItem {
  comment: MarginComment;
  height: number;
}

interface Choice {
  commentId: string;
  start: number;
  placed: boolean;
}

interface SuffixResult {
  count: number;
  distance: number;
  choices: Choice[];
}

function compareSuffix(a: SuffixResult, b: SuffixResult): number {
  if (a.count !== b.count) return b.count - a.count; // 多者优
  if (a.distance !== b.distance) return a.distance - b.distance; // 距离小者优
  // 确定性兜底：按顺序的起始行向量字典序（未放记 0）
  const va = a.choices.map((c) => (c.placed ? c.start : 0));
  const vb = b.choices.map((c) => (c.placed ? c.start : 0));
  for (let i = 0; i < Math.min(va.length, vb.length); i++) {
    if (va[i] !== vb[i]) return va[i] - vb[i];
  }
  return 0;
}

/**
 * 求解旁栏摆放。
 *
 * 序列 order 按 (anchor, seq) 排序；DP 状态 (k, r)：
 * 处理到序列第 k 条、上一条已放批注占到 r-1 行（下一条最早从 r 开始）。
 * 每条批注可跳过（列栏外，固定批注除外）或选一个起始行；固定批注只有
 * fixedStart 一个选项。目标字典序：放入数最多 → 距离和最小 → 稳定兜底。
 */
export function solveMargin(
  comments: readonly MarginComment[],
  draft: { capacity: number; lineCount: number },
): MarginSolution {
  const C = Math.max(1, Math.floor(draft.capacity) || 1);
  const L = Math.max(0, Math.floor(draft.lineCount) || 0);

  const conflicts: MarginConflict[] = [];
  const issues: MarginIssue[] = [];

  const anchorValid = (c: MarginComment): boolean =>
    Number.isInteger(c.anchor) && c.anchor >= 1 && c.anchor <= L;

  for (const c of comments) {
    if (!anchorValid(c)) {
      issues.push({
        kind: 'bad-anchor',
        commentId: c.id,
        seqLabel: c.seq + 1,
        message: `第 ${c.seq + 1} 条批注所指行号 ${c.anchor} 超出底稿 1–${L} 行范围，暂列栏外。`,
      });
    }
  }

  const valid = comments.filter(anchorValid);
  const order: ChainItem[] = [...valid]
    .sort((a, b) => a.anchor - b.anchor || a.seq - b.seq)
    .map((comment) => ({ comment, height: commentHeight(comment) }));

  /* ---- 固定批注合法性：越界 / 重叠 / 乱序 ---- */
  const fixedItems = order.filter((it) => it.comment.fixedStart !== null);
  for (const it of fixedItems) {
    const c = it.comment;
    const s = c.fixedStart as number;
    const e = s + it.height - 1;
    if (!Number.isInteger(s) || s < 1 || e > C) {
      conflicts.push({
        kind: 'out-of-bounds',
        commentId: c.id,
        seqLabel: c.seq + 1,
        message: `固定批注越界：第 ${c.seq + 1} 条批注（所指第 ${c.anchor} 行，整条 ${it.height} 行）固定起始第 ${s} 行，占到第 ${e} 行，超出旁栏容量 ${C} 行。`,
      });
    }
  }
  for (let i = 0; i < fixedItems.length; i++) {
    for (let j = i + 1; j < fixedItems.length; j++) {
      const a = fixedItems[i]; // order 中更早（所指行更靠上）
      const b = fixedItems[j];
      const sa = a.comment.fixedStart as number;
      const sb = b.comment.fixedStart as number;
      const ea = sa + a.height - 1;
      const eb = sb + b.height - 1;
      const overlap = Math.max(sa, sb) <= Math.min(ea, eb) && sa >= 1 && sb >= 1;
      if (overlap) {
        conflicts.push({
          kind: 'overlap',
          commentId: b.comment.id,
          seqLabel: b.comment.seq + 1,
          relatedCommentId: a.comment.id,
          relatedSeqLabel: a.comment.seq + 1,
          message: `固定批注重叠：第 ${b.comment.seq + 1} 条与第 ${a.comment.seq + 1} 条的固定位置在第 ${
            Math.max(sa, sb)
          }–${Math.min(ea, eb)} 行相交；批注须整条摆放且不得重叠。`,
        });
      } else if (sb < sa) {
        conflicts.push({
          kind: 'order',
          commentId: b.comment.id,
          seqLabel: b.comment.seq + 1,
          relatedCommentId: a.comment.id,
          relatedSeqLabel: a.comment.seq + 1,
          message: `固定批注乱序：第 ${b.comment.seq + 1} 条所指第 ${b.comment.anchor} 行（更靠下），固定在第 ${sb} 行，却排在所指第 ${a.comment.anchor} 行、固定第 ${sa} 行的第 ${a.comment.seq + 1} 条之前，与「按所指行从上到下」的顺序冲突。`,
        });
      }
    }
  }

  const basePlacements: MarginPlacement[] = [...comments]
    .sort((a, b) => a.seq - b.seq)
    .map((c) => {
      const h = commentHeight(c);
      const fixed = c.fixedStart !== null;
      const s = fixed ? (c.fixedStart as number) : 0;
      return {
        commentId: c.id,
        seq: c.seq,
        anchor: c.anchor,
        height: h,
        start: s,
        end: fixed ? s + h - 1 : 0,
        fixed,
        placed: false,
      };
    });

  if (conflicts.length > 0) {
    // 固定批注存在硬冲突：不给新排法，调用方沿用上次有效排法
    return {
      feasible: false,
      capacity: C,
      lineCount: L,
      placements: basePlacements,
      placedIds: [],
      unplacedIds: comments.map((c) => c.id),
      conflicts,
      issues,
      placedCount: 0,
      totalDistance: 0,
    };
  }

  /* ---- 动态规划求最优摆放 ---- */
  const memo = new Map<string, SuffixResult>();
  // 死路：当前状态下剩余序列（含必须入栏的固定批注）无法合法摆放
  const DEAD: SuffixResult = { count: Number.NEGATIVE_INFINITY, distance: Number.POSITIVE_INFINITY, choices: [] };

  const solveSuffix = (k: number, r: number): SuffixResult => {
    if (k >= order.length) return { count: 0, distance: 0, choices: [] };
    const key = `${k}|${r}`;
    const cached = memo.get(key);
    if (cached) return cached;

    const { comment, height: h } = order[k];
    const candidates: SuffixResult[] = [];

    const assemble = (choice: Choice, suffix: SuffixResult): SuffixResult => {
      if (suffix.count === Number.NEGATIVE_INFINITY) return DEAD;
      return {
        count: (choice.placed ? 1 : 0) + suffix.count,
        distance:
          (choice.placed && choice.start >= 1 ? Math.abs(choice.start - comment.anchor) : 0) +
          suffix.distance,
        choices: [choice, ...suffix.choices],
      };
    };

    // 自动批注可以跳过（放不下时列栏外）；固定批注必须入栏
    if (comment.fixedStart === null) {
      candidates.push(assemble({ commentId: comment.id, start: 0, placed: false }, solveSuffix(k + 1, r)));
    }

    const starts: number[] =
      comment.fixedStart !== null
        ? [comment.fixedStart as number]
        : Array.from({ length: C - h + 1 }, (_, i) => i + 1);

    for (const s of starts) {
      if (!Number.isInteger(s) || s < 1 || s + h - 1 > C) continue;
      if (s < r) continue; // 与序列中上一条已放批注重叠或乱序
      candidates.push(
        assemble({ commentId: comment.id, start: s, placed: true }, solveSuffix(k + 1, s + h)),
      );
    }

    let best: SuffixResult | null = null;
    for (const cand of candidates) {
      if (cand.count === Number.NEGATIVE_INFINITY) continue; // 死路分支
      if (!best || compareSuffix(cand, best) < 0) best = cand;
    }
    const result = best ?? DEAD;
    memo.set(key, result);
    return result;
  };

  const optimum = solveSuffix(0, 1);
  const choiceById = new Map<string, Choice>();
  for (const choice of optimum.choices) choiceById.set(choice.commentId, choice);

  const placements: MarginPlacement[] = [...comments]
    .sort((a, b) => a.seq - b.seq)
    .map((c) => {
      const h = commentHeight(c);
      const choice = choiceById.get(c.id);
      const placed = choice?.placed === true;
      const start = placed ? (choice?.start ?? 0) : 0;
      return {
        commentId: c.id,
        seq: c.seq,
        anchor: c.anchor,
        height: h,
        start,
        end: placed ? start + h - 1 : 0,
        fixed: c.fixedStart !== null,
        placed,
      };
    });

  const placedIds = placements.filter((p) => p.placed).map((p) => p.commentId);
  const unplacedIds = placements.filter((p) => !p.placed).map((p) => p.commentId);
  const totalDistance = placements.reduce(
    (sum, p) => (p.placed ? sum + Math.abs(p.start - p.anchor) : sum),
    0,
  );

  return {
    feasible: true,
    capacity: C,
    lineCount: L,
    placements,
    placedIds,
    unplacedIds,
    conflicts: [],
    issues,
    placedCount: placedIds.length,
    totalDistance,
  };
}
