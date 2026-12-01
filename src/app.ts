import type { Footnote, LayoutInput, LayoutResult, Paragraph } from './layout';
import { paginate } from './layout';
import { parseFootnotes, parseParagraphs } from './parse';
import {
  SAMPLE_FOOTNOTES,
  SAMPLE_OLD_STARTS,
  SAMPLE_PAGE_LINES,
  SAMPLE_PARAGRAPHS,
} from './sample';
import {
  MAX_DRAFT_CAPACITY,
  MAX_MARGIN_COMMENTS,
  buildBaseDraft,
  draftCapacityFor,
  pageCanBeDraft,
  parseCommentLines,
  solveMargin,
} from './margin';
import type {
  BaseDraft,
  MarginComment,
  MarginConflict,
  MarginIssue,
  MarginPlacement,
  MarginSolution,
} from './margin';
import './style.css';

interface ProofState {
  paragraphsText: string;
  footnotesText: string;
  linesPerPage: number;
  oldStartsText: string;
  /** 改注前的对照稿 */
  baseline: LayoutResult | null;
}

const STORAGE_KEY = 'proof-paginator-state-v1';

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function initialState(): ProofState {
  return {
    paragraphsText: SAMPLE_PARAGRAPHS,
    footnotesText: SAMPLE_FOOTNOTES,
    linesPerPage: SAMPLE_PAGE_LINES,
    oldStartsText: SAMPLE_OLD_STARTS,
    baseline: null,
  };
}

function loadState(): ProofState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return initialState();
    const parsed = JSON.parse(raw) as Partial<ProofState>;
    return {
      paragraphsText:
        typeof parsed.paragraphsText === 'string' ? parsed.paragraphsText : SAMPLE_PARAGRAPHS,
      footnotesText:
        typeof parsed.footnotesText === 'string' ? parsed.footnotesText : SAMPLE_FOOTNOTES,
      linesPerPage:
        typeof parsed.linesPerPage === 'number' && parsed.linesPerPage > 0
          ? parsed.linesPerPage
          : SAMPLE_PAGE_LINES,
      oldStartsText:
        typeof parsed.oldStartsText === 'string' ? parsed.oldStartsText : SAMPLE_OLD_STARTS,
      baseline: null,
    };
  } catch {
    return initialState();
  }
}

const state = loadState();

function persist(): void {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        paragraphsText: state.paragraphsText,
        footnotesText: state.footnotesText,
        linesPerPage: state.linesPerPage,
        oldStartsText: state.oldStartsText,
      }),
    );
  } catch {
    /* 隐私模式下忽略 */
  }
}

function currentInput(): LayoutInput {
  const paragraphs: Paragraph[] = parseParagraphs(state.paragraphsText);
  const footnotes: Footnote[] = parseFootnotes(state.footnotesText);
  return {
    paragraphs,
    footnotes,
    linesPerPage: state.linesPerPage,
    oldPageStarts: state.oldStartsText
      .split(/[\s,，、;；]+/u)
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

/* ------------------------------------------------------- 旁栏批注台状态 */

const ANNOTATION_STORAGE_KEY = 'proof-margin-v1';

/** 最近一次「无固定冲突」的有效排法及其批注快照；冲突时旁栏继续渲染它 */
interface AppliedArrangement {
  solution: MarginSolution;
  comments: MarginComment[];
}

interface AnnotationState {
  draft: BaseDraft | null;
  comments: MarginComment[];
  nextSeq: number;
  applied: AppliedArrangement | null;
  /** 当前批注数据下的固定批注冲突；非空时旁栏沿用 applied */
  conflicts: MarginConflict[];
  issues: MarginIssue[];
  /** 登记表单的未提交内容，重渲染时保留 */
  form: { anchor: string; text: string; fixed: string };
  status: { kind: 'ok' | 'error' | 'info'; text: string } | null;
}

function emptyAnnotation(): AnnotationState {
  return {
    draft: null,
    comments: [],
    nextSeq: 0,
    applied: null,
    conflicts: [],
    issues: [],
    form: { anchor: '', text: '', fixed: '' },
    status: null,
  };
}

function loadAnnotation(): AnnotationState {
  const a = emptyAnnotation();
  try {
    const raw = localStorage.getItem(ANNOTATION_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AnnotationState>;
      if (parsed.draft && Array.isArray(parsed.draft.lines) && parsed.draft.lines.length > 0) {
        a.draft = parsed.draft;
      }
      if (Array.isArray(parsed.comments)) {
        a.comments = parsed.comments.filter(
          (c): c is MarginComment =>
            !!c && typeof c.id === 'string' && Number.isInteger(c.seq) && Array.isArray(c.textLines),
        );
        a.nextSeq =
          Number.isInteger(parsed.nextSeq) && (parsed.nextSeq as number) > 0
            ? (parsed.nextSeq as number)
            : a.comments.reduce((max, c) => Math.max(max, c.seq + 1), 0);
      }
      if (
        parsed.applied &&
        parsed.applied.solution &&
        Array.isArray(parsed.applied.comments)
      ) {
        a.applied = parsed.applied as AppliedArrangement;
      }
      if (parsed.form && typeof parsed.form === 'object') {
        a.form = {
          anchor: typeof parsed.form.anchor === 'string' ? parsed.form.anchor : '',
          text: typeof parsed.form.text === 'string' ? parsed.form.text : '',
          fixed: typeof parsed.form.fixed === 'string' ? parsed.form.fixed : '',
        };
      }
    }
  } catch {
    /* 存储损坏时从空批注台开始 */
  }
  recomputeAnnotation(a);
  persistAnnotation(a);
  return a;
}

function persistAnnotation(a?: AnnotationState): void {
  const target = a ?? annotation;
  try {
    localStorage.setItem(
      ANNOTATION_STORAGE_KEY,
      JSON.stringify({
        draft: target.draft,
        comments: target.comments,
        nextSeq: target.nextSeq,
        applied: target.applied,
        form: target.form,
      }),
    );
  } catch {
    /* 隐私模式下忽略 */
  }
}

/**
 * 按当前批注重算旁栏。固定批注存在越界/重叠/乱序冲突时返回 true，
 * 且不替换 applied —— 旁栏继续显示上一次有效排法（原文与排法照留）。
 */
function recomputeAnnotation(a: AnnotationState): boolean {
  a.conflicts = [];
  a.issues = [];
  if (!a.draft) {
    a.applied = null;
    return false;
  }
  const solution = solveMargin(a.comments, {
    capacity: a.draft.capacity,
    lineCount: a.draft.lines.length,
  });
  a.issues = solution.issues;
  if (solution.feasible) {
    a.applied = {
      solution,
      comments: a.comments.map((c) => ({ ...c, textLines: [...c.textLines] })),
    };
    return false;
  }
  a.conflicts = solution.conflicts;
  return true;
}

const annotation: AnnotationState = loadAnnotation();

/** 最近一次渲染使用的输入与结果，供「选作底稿」按钮取快照 */
let latestLayout: { input: LayoutInput; result: LayoutResult } | null = null;

const MC_COLORS = [
  '#8a2f1d',
  '#2f6b4f',
  '#1f5f8b',
  '#8a6d1d',
  '#6d3b8a',
  '#b04a2f',
  '#2f7a6b',
  '#9a2318',
  '#3d5a80',
  '#7a5210',
  '#5b4a8a',
  '#446b2f',
];

function mcColor(seq: number): string {
  return MC_COLORS[((seq % MC_COLORS.length) + MC_COLORS.length) % MC_COLORS.length];
}

function showBenchStatus(kind: 'ok' | 'error' | 'info', text: string): void {
  annotation.status = { kind, text };
  const el = document.querySelector<HTMLElement>('#annotationStatus');
  if (el) {
    el.className = `bench-status bench-status--${kind}`;
    el.textContent = text;
  }
}

function noteLineCount(footnote: Footnote): number {
  return footnote.lines.filter((line) => line.trim()).length;
}

/* ------------------------------------------------------------------ 渲染 */

function renderPage(page: LayoutResult['pages'][number], input: LayoutInput): string {
  const byId = new Map(input.footnotes.map((f) => [f.id.trim(), f]));
  const blocks = page.body
    .map((block) => {
      const lines = block.lines
        .map((line) => `<span class="body-line">${escapeHtml(line)}</span>`)
        .join('');
      const refs =
        block.footnoteRefs.length > 0
          ? `<div class="block-refs">引${block.footnoteRefs
              .map((id) => {
                const n = byId.get(id);
                const badge = n && page.sharedFootnoteIds.includes(id) ? ' ref--shared' : '';
                return `<span class="ref-id${badge}">${escapeHtml(id)}</span>`;
              })
              .join('')}</div>`
          : '';
      const mark = block.overflow
        ? `<div class="overflow-mark">此段连同脚注超过每页 ${input.linesPerPage} 行，无法整段排入</div>`
        : '';
      return `<article class="block${block.overflow ? ' block--overflow' : ''}">
        <div class="block-head"><span class="block-number">§${escapeHtml(block.number)}</span>${refs}</div>
        ${mark}
        <div class="block-lines">${lines}</div>
      </article>`;
    })
    .join('');

  const notes =
    page.footnoteIds.length === 0
      ? ''
      : `<div class="page-notes">
          <div class="notes-label">页底脚注 · ${page.footnoteLines} 行${
            page.sharedFootnoteIds.length > 0
              ? ` · ${page.sharedFootnoteIds.join('、')} 本页共用，只排一次`
              : ''
          }</div>
          <ol class="notes">${page.footnoteIds
            .map((id) => {
              const note = byId.get(id);
              const shared = page.sharedFootnoteIds.includes(id) ? ' note--shared' : '';
              const text = note
                ? note.lines
                    .filter((line) => line.trim())
                    .map((line) => `<span class="note-line">${escapeHtml(line)}</span>`)
                    .join('')
                : '<span class="note-missing">脚注表中没有这一条</span>';
              return `<li class="note${shared}" data-note="${escapeHtml(id)}">
                <span class="note-id">${escapeHtml(id)}</span>
                <span class="note-text">${text}</span>
              </li>`;
            })
            .join('')}</ol>
        </div>`;

  const draftActive = annotation.draft?.sourcePage === page.number;
  const draftSelectable = pageCanBeDraft(page);
  const selectDraftButton = `<button type="button"
      class="button button--small select-draft${draftActive ? ' select-draft--active' : ''}"
      data-select-draft="${page.number}"
      ${draftSelectable ? '' : 'disabled'}
      title="${
        draftSelectable
          ? '把这一页快照为旁栏底稿：正文与脚注行连续编号，批注对着这张底稿'
          : `该页合计 ${page.totalLines} 行且超过上限或超过 ${MAX_DRAFT_CAPACITY} 行硬顶，不能作底稿`
      }">${draftActive ? `底稿 · 第 ${page.number} 页` : '选作底稿'}</button>`;

  return `<section class="page${page.overflows ? ' page--overflow' : ''}" data-page="${page.number}">
    <header class="page-head">
      <span class="page-number">第 ${page.number} 页</span>
      <span class="page-start">页首 §${escapeHtml(page.startsWithParagraph)}</span>
      ${page.keepsLegacyStart ? '<span class="badge badge--legacy">旧稿页首</span>' : ''}
      ${page.sharedFootnoteIds.length > 0 ? '<span class="badge badge--shared">含共用脚注</span>' : ''}
      ${selectDraftButton}
    </header>
    ${blocks}
    ${notes}
    <footer class="page-foot">
      正文 ${page.bodyLines} 行 · 脚注 ${page.footnoteLines} 行 ·
      <span class="${page.overflows ? 'over' : ''}">合计 ${page.totalLines} / ${input.linesPerPage} 行</span>
    </footer>
  </section>`;
}

function stat(label: string, value: string, tone = ''): string {
  return `<div class="stat ${tone}"><span class="stat-value">${value}</span><span class="stat-label">${escapeHtml(label)}</span></div>`;
}

function renderResult(result: LayoutResult, input: LayoutInput): string {
  const sharedPages = result.pages.filter((p) => p.sharedFootnoteIds.length > 0);
  const legacyLine = !result.legacyApplied
    ? result.legacyWithdrawnReason
      ? '旧校样已撤下'
      : '未参与（无旧页首）'
    : `${result.legacyRetained} / ${result.legacyTotal}`;

  const banner = result.legacyWithdrawnReason
    ? `<div class="banner banner--withdraw" role="status">
        <strong>旧校样已撤下</strong>
        <span>${escapeHtml(result.legacyWithdrawnReason)}</span>
        <span>下方按新行数试排，标红段落需人工拆段或放宽行数。</span>
      </div>`
    : '';

  const warnings =
    result.warnings.length > 0
      ? `<ul class="warnings">${result.warnings.map((w) => `<li>⚠ ${escapeHtml(w)}</li>`).join('')}</ul>`
      : '';

  const baseline = state.baseline;
  let compare = '';
  if (baseline) {
    const delta = result.totalPages - baseline.totalPages;
    const deltaText = delta === 0 ? '总页数不变' : delta > 0 ? `多 ${delta} 页` : `少 ${-delta} 页`;
    compare = `<div class="compare">
      <span>对照稿 ${baseline.totalPages} 页 / 旧页首 ${baseline.legacyRetained}/${baseline.legacyTotal}</span>
      <span>现在 ${result.totalPages} 页 / 旧页首 ${result.legacyRetained}/${result.legacyTotal}</span>
      <span class="${delta > 0 ? 'change--bad' : 'change--ok'}">${deltaText}</span>
    </div>`;
  }

  const pagesHtml =
    input.paragraphs.length === 0
      ? '<div class="empty">还没有正文。按「## 段号 | 引用脚注」格式录入。</div>'
      : `<div class="pages">${result.pages.map((p) => renderPage(p, input)).join('')}</div>`;

  return `<div class="results">
    <div class="summary">
      ${stat('总页数', String(result.totalPages), 'stat--primary')}
      ${stat('正文段数', String(input.paragraphs.length))}
      ${stat('旧稿页首保留', legacyLine, result.legacyApplied ? 'stat--ok' : 'stat--muted')}
      ${stat('含共用脚注页', String(sharedPages.length))}
      ${stat(
        '装不下一页',
        result.overflowParagraphNumbers.length > 0
          ? `§${result.overflowParagraphNumbers.join('、§')}`
          : '无',
        result.overflowParagraphNumbers.length > 0 ? 'stat--bad' : '',
      )}
    </div>
    ${banner}
    ${compare}
    ${warnings}
    ${renderBench()}
    ${pagesHtml}
  </div>`;
}

/* ------------------------------------------------------- 旁栏校对台渲染 */

function renderBench(): string {
  const a = annotation;
  if (!a.draft) {
    return `<section class="bench bench--empty" id="marginBench" aria-label="旁栏校对">
      <div class="bench-empty-inner">
        <h2>旁栏校对 · 先选一张底稿</h2>
        <p>校对员把修改意见贴在校样相应行的旁边：在下方试排页的页头点 <strong>「选作底稿」</strong>，选一张<strong>未超行数上限</strong>的页作为底稿。底稿的正文行与脚注行会连续标出按行号，旁栏沿用底稿的每页行数上限（最多 ${MAX_DRAFT_CAPACITY} 行）。</p>
        <p class="bench-empty-note">选定底稿后可以继续改注、重新试排，批注仍对着这张快照底稿；批注最多登记 ${MAX_MARGIN_COMMENTS} 条，整条摆放、不重叠，可指定固定起始行。</p>
      </div>
    </section>`;
  }

  const draft = a.draft;
  const lineCount = draft.lines.length;
  const bodyCount = draft.lines.filter((l) => l.kind === 'body').length;
  const noteCount = lineCount - bodyCount;
  const frozen = a.conflicts.length > 0;
  const applied = a.applied;
  const solution = applied?.solution ?? null;
  const snapshotById = new Map<string, MarginComment>(
    applied ? applied.comments.map((c) => [c.id, c]) : [],
  );
  const placementById = new Map<string, MarginPlacement>(
    solution ? solution.placements.map((p) => [p.commentId, p]) : [],
  );
  const conflictIds = new Set(a.conflicts.map((c) => c.commentId));

  /* 底稿行（带连续行号与批注锚点标记） */
  const firstNoteNo = draft.lines.find((l) => l.kind === 'note')?.no ?? -1;
  const draftRows = draft.lines
    .map((line) => {
      const pins = (applied?.comments ?? [])
        .filter((c) => c.anchor === line.no)
        .map((c) => {
          const p = placementById.get(c.id);
          const color = mcColor(c.seq);
          return `<span class="anchor-pin${p?.placed ? '' : ' anchor-pin--outside'}"
            style="--mc:${color}" data-pin-comment="${escapeHtml(c.id)}"
            title="第 ${c.seq + 1} 条批注 · 所指第 ${line.no} 行${p?.placed ? ` · 栏内起始第 ${p.start} 行` : ' · 栏外待排'}">M${c.seq + 1}</span>`;
        })
        .join('');
      return `<div class="draft-line draft-line--${line.kind}${line.no === firstNoteNo ? ' draft-line--note-first' : ''}" data-line-no="${line.no}">
        <span class="draft-no">${line.no}</span>
        <span class="draft-pins">${pins}</span>
        <span class="draft-owner">${line.kind === 'note' ? `注 ${escapeHtml(line.owner)}` : `§${escapeHtml(line.owner)}`}</span>
        <span class="draft-text" title="${escapeHtml(line.text)}">${escapeHtml(line.text)}</span>
      </div>`;
    })
    .join('');

  /* 旁栏内已摆放的批注卡片（几何取自最近有效排法；冲突冻结时即旧排法） */
  const marginCards = solution
    ? solution.placements
        .filter((p) => p.placed)
        .map((p) => {
          const c = snapshotById.get(p.commentId);
          if (!c) return '';
          const color = mcColor(p.seq);
          const lines = c.textLines
            .map((t) => `<span class="mc-line">${escapeHtml(t)}</span>`)
            .join('');
          return `<article class="mc ${p.fixed ? 'mc--fixed' : 'mc--auto'}"
              data-comment-id="${escapeHtml(p.commentId)}"
              data-start="${p.start}" data-span="${p.height}" data-fixed="${p.fixed ? 'true' : 'false'}"
              style="top:calc(${(p.start - 1) * 1} * var(--row-h));height:calc(${p.height} * var(--row-h));--mc:${color};"
              aria-label="第 ${p.seq + 1} 条批注，所指第 ${p.anchor} 行，起始第 ${p.start} 行${p.fixed ? '，固定' : ''}">
            <span class="mc-badge">M${p.seq + 1}${p.fixed ? '<span class="mc-lock">固</span>' : ''}</span>
            <div class="mc-lines">${lines}</div>
          </article>`;
        })
        .join('')
    : '';

  /* 栏外待排卡片 */
  const outsideCards = solution
    ? solution.unplacedIds
        .map((id) => {
          const c = snapshotById.get(id);
          const p = placementById.get(id);
          if (!c) return '';
          const color = mcColor(c.seq);
          const reason = a.issues.find((i) => i.commentId === id)?.message;
          return `<article class="mc mc--stack" data-comment-id="${escapeHtml(id)}" style="--mc:${color}">
            <div class="mc-stack-head">
              <span class="mc-badge mc-badge--static" style="--mc:${color}">M${c.seq + 1}</span>
              <span>所指第 ${c.anchor} 行 · ${c.fixedStart !== null ? `固定第 ${c.fixedStart} 行` : '自动'}${
                p && !p.placed && c.fixedStart === null ? ' · 容量内放不下' : ''
              }</span>
            </div>
            <div class="mc-stack-text">${c.textLines.map((t) => `<span>${escapeHtml(t)}</span>`).join('')}</div>
            ${reason ? `<div class="mc-stack-reason">⚠ ${escapeHtml(reason)}</div>` : ''}
          </article>`;
        })
        .join('')
    : '';

  const conflictPanel = a.conflicts.length
    ? `<div class="margin-conflicts" id="marginConflicts" role="alert">
        <div class="margin-conflicts-title">⚠ 固定批注有 ${a.conflicts.length} 处问题——旁栏保持上一次有效排法，批注原文与排法照留；改好后会自动重排：</div>
        <ul>${a.conflicts
          .map(
            (c) =>
              `<li class="margin-conflict" data-conflict-comment="${escapeHtml(c.commentId)}">${escapeHtml(
                c.message,
              )}</li>`,
          )
          .join('')}</ul>
      </div>`
    : '';

  const issuePanel =
    a.issues.length > 0
      ? `<ul class="margin-issues">${a.issues
          .map((i) => `<li>⚠ ${escapeHtml(i.message)}</li>`)
          .join('')}</ul>`
      : '';

  const status = a.status
    ? `<div id="annotationStatus" class="bench-status bench-status--${a.status.kind}">${escapeHtml(
        a.status.text,
      )}</div>`
    : `<div id="annotationStatus" class="bench-status" aria-live="polite"></div>`;

  const registryItems = a.comments
    .slice()
    .sort((x, y) => x.seq - y.seq)
    .map((c) => {
      const here = a.conflicts.filter((cf) => cf.commentId === c.id);
      const p = placementById.get(c.id);
      const placementText = !solution
        ? '尚未排算'
        : p?.placed
          ? `${frozen && conflictIds.has(c.id) ? '沿用旧排法：' : ''}栏内第 ${p.start} 行起 · 占 ${p.height} 行`
          : '栏外待排';
      return `<li class="comment-item${here.length > 0 ? ' comment-item--conflict' : ''}" data-comment-id="${escapeHtml(c.id)}">
        <div class="ci-head">
          <span class="ci-label">登记 #${c.seq + 1}</span>
          <span class="ci-anchor">所指第 <strong>${c.anchor}</strong> 行 / 底稿共 ${lineCount} 行</span>
          <span class="ci-state ci-state--${c.fixedStart !== null ? 'fixed' : 'auto'}">${
            c.fixedStart !== null ? `固定起始第 ${c.fixedStart} 行` : '自动摆放'
          }</span>
        </div>
        ${here.map((cf) => `<div class="ci-reason">⚠ ${escapeHtml(cf.message)}</div>`).join('')}
        <div class="ci-fields">
          <label class="ci-field"><span>所指行号</span>
            <input class="ci-anchor-input" data-edit-anchor type="number" min="1" max="${lineCount}" step="1" value="${c.anchor}" aria-label="第 ${c.seq + 1} 条批注所指行号">
          </label>
          <label class="ci-field ci-field--text"><span>批注文字（已断好，每行一条）</span>
            <textarea data-edit-text rows="2" spellcheck="false" aria-label="第 ${c.seq + 1} 条批注文字">${escapeHtml(
              c.textLines.join('\n'),
            )}</textarea>
          </label>
          <label class="ci-field"><span>固定起始行（可空）</span>
            <input class="ci-fixed-input" data-edit-fixed type="number" min="1" max="${draft.capacity}" step="1" value="${
              c.fixedStart ?? ''
            }" placeholder="自动" aria-label="第 ${c.seq + 1} 条批注固定起始行">
          </label>
        </div>
        <div class="ci-actions">
          <button type="button" class="button button--small button--primary" data-action="save-comment" data-comment-id="${escapeHtml(
            c.id,
          )}">保存修改</button>
          ${
            c.fixedStart !== null
              ? `<button type="button" class="button button--small" data-action="unfix-comment" data-comment-id="${escapeHtml(
                  c.id,
                )}">解除固定</button>`
              : ''
          }
          <button type="button" class="button button--small button--danger" data-action="delete-comment" data-comment-id="${escapeHtml(
            c.id,
          )}">删除</button>
          <span class="ci-placement">${escapeHtml(placementText)}</span>
        </div>
      </li>`;
    })
    .join('');

  const formDisabled = a.comments.length >= MAX_MARGIN_COMMENTS;

  return `<section class="bench" id="marginBench" aria-label="旁栏校对台">
    <div class="bench-head">
      <div class="bench-title-block">
        <h2>旁栏校对台</h2>
        <div class="bench-sub">
          底稿：试排第 ${draft.sourcePage} 页（页首 §${escapeHtml(draft.sourceStartsWith)}）快照 ·
          正文 ${bodyCount} 行 + 脚注 ${noteCount} 行 = ${lineCount} 个编号行 ·
          旁栏容量 <strong>${draft.capacity}</strong> 行${draft.capacity >= MAX_DRAFT_CAPACITY ? `（${MAX_DRAFT_CAPACITY} 行硬顶）` : '（沿用该页每页行数上限）'}
        </div>
      </div>
      <div class="bench-head-actions">
        <button type="button" class="button button--ghost button--small" data-action="clear-draft">清除底稿与批注</button>
      </div>
    </div>

    ${conflictPanel}
    ${issuePanel}
    ${status}

    <div class="proof-frame">
      <div class="proof-spread" style="--row-h:28px;--line-count:${lineCount};--cap-count:${draft.capacity};">
        <div class="proof-page" aria-label="底稿，行号已标出">
          ${draftRows}
        </div>
        <aside class="margin-column" aria-label="旁栏">
          <div class="margin-grid" id="marginGrid" data-capacity="${draft.capacity}"
               style="height:calc(${draft.capacity} * var(--row-h));"
               aria-label="旁栏行网格，容量 ${draft.capacity} 行">
            ${marginCards}
          </div>
          <div class="margin-unplaced">
            <h3>栏外待排 · ${solution?.unplacedIds.length ?? 0} 条</h3>
            <p class="margin-unplaced-hint">容量内放不下（或所指行号无效）的批注列在旁栏下方；可改短文字、指定固定行或删除后重排。</p>
            <div class="mc-stack">${outsideCards || '<span class="mc-stack-empty">暂无栏外批注。</span>'}</div>
          </div>
        </aside>
      </div>
    </div>

    <section class="comment-registry-panel" aria-label="批注登记">
      <div class="registry-head">
        <h3>批注登记 <span class="registry-count">${a.comments.length} / ${MAX_MARGIN_COMMENTS}</span></h3>
        <p>填所指底稿行号与已断好的批注文字；旁栏按「所指行从上到下、同行按登记顺序」整条摆放、不重叠，先求放入最多，再求起始行与所指行距离之和最小。</p>
      </div>
      <form class="comment-form" id="commentForm" autocomplete="off">
        <label class="cf-field"><span>所指行号 *</span>
          <input id="newAnchor" type="number" min="1" max="${lineCount}" step="1" placeholder="如 5" value="${escapeHtml(
            a.form.anchor,
          )}" ${formDisabled ? 'disabled' : ''}>
        </label>
        <label class="cf-field cf-field--text"><span>批注文字 *（已断好，每行一条）</span>
          <textarea id="newCommentText" rows="3" spellcheck="false" placeholder="第一行修改意见&#10;第二行修改意见" ${
            formDisabled ? 'disabled' : ''
          }>${escapeHtml(a.form.text)}</textarea>
        </label>
        <label class="cf-field"><span>固定起始行（可选）</span>
          <input id="newFixedStart" type="number" min="1" max="${draft.capacity}" step="1" placeholder="自动摆放" value="${escapeHtml(
            a.form.fixed,
          )}" ${formDisabled ? 'disabled' : ''}>
        </label>
        <button type="button" id="addComment" class="button button--primary" data-action="add-comment" ${
          formDisabled ? 'disabled' : ''
        }>登记批注</button>
      </form>
      ${
        a.comments.length === 0
          ? '<div class="registry-empty">还没有批注。登记第一条后，它会整条出现在旁栏与所指行对齐的位置。</div>'
          : `<ul class="comment-registry">${registryItems}</ul>`
      }
    </section>
  </section>`;
}

/* ------------------------------------------------------------------ 编辑面板 */

function footnoteEditor(footnotes: Footnote[]): string {
  return `<div class="footnote-editor">
    <div class="editor-head">
      <h2>脚注逐行文字</h2>
      <div class="editor-hint">每行 <code>编号 | 文字</code>，段间用 <code>/</code> 分行。改完点「重新试排」。</div>
    </div>
    <textarea id="footnotes" spellcheck="false" aria-label="脚注逐行文字">${escapeHtml(
      state.footnotesText,
    )}</textarea>
    <ul class="footnote-stats">
      ${footnotes
        .map(
          (f) =>
            `<li><span>${escapeHtml(f.id)}</span><span>${noteLineCount(f)} 行</span></li>`,
        )
        .join('')}
    </ul>
  </div>`;
}

function render(): void {
  const app = document.querySelector<HTMLDivElement>('#app');
  if (!app) return;
  const input = currentInput();
  const result = paginate(input);
  latestLayout = { input, result };

  app.innerHTML = `<main class="shell">
    <header class="topbar">
      <div>
        <h1>校样分页台</h1>
        <p class="subtitle">改一条脚注，重排页底与分页：先求总页数最少，再尽量保住旧稿页首段号。选一张未超限的页作底稿，还能在旁栏登记并自动摆放校对批注。</p>
      </div>
      <div class="top-actions">
        <button id="layout" class="button button--primary">重新试排</button>
        <button id="baseline" class="button">存为对照稿</button>
        <button id="reset" class="button button--ghost">恢复样例</button>
      </div>
    </header>

    <section class="settings">
      <label class="field">
        <span>每页行数上限</span>
        <input id="linesPerPage" type="number" min="1" step="1" value="${input.linesPerPage}" />
      </label>
      <label class="field field--wide">
        <span>旧稿页首段号</span>
        <input id="oldStarts" type="text" value="${escapeHtml(state.oldStartsText)}" />
      </label>
      <div class="settings-note">正文与脚注的行数合计不得超过上限；旧页首按段号匹配。</div>
    </section>

    <section class="workspace">
      <div class="editor">
        <div class="editor-head">
          <h2>正文（已断行）</h2>
          <div class="editor-hint">每段以 <code>## 段号 | 引用脚注</code> 起头，其下每行一个排版行。</div>
        </div>
        <textarea id="paragraphs" spellcheck="false" aria-label="正文已断行段落">${escapeHtml(
          state.paragraphsText,
        )}</textarea>
      </div>
      <div class="editor">
        ${footnoteEditor(input.footnotes)}
      </div>
    </section>

    <section class="result-panel">
      ${renderResult(result, input)}
    </section>
  </main>`;
  bindEvents();
}

/* ------------------------------------------------------------------ 交互 */

function readEditors(): void {
  const paragraphs = document.querySelector<HTMLTextAreaElement>('#paragraphs');
  const footnotes = document.querySelector<HTMLTextAreaElement>('#footnotes');
  const lines = document.querySelector<HTMLInputElement>('#linesPerPage');
  const starts = document.querySelector<HTMLInputElement>('#oldStarts');
  if (paragraphs) state.paragraphsText = paragraphs.value;
  if (footnotes) state.footnotesText = footnotes.value;
  if (lines) {
    const value = Math.floor(Number(lines.value));
    state.linesPerPage = Number.isFinite(value) && value > 0 ? value : SAMPLE_PAGE_LINES;
  }
  if (starts) state.oldStartsText = starts.value;
}

function bindEvents(): void {
  document.querySelector<HTMLButtonElement>('#layout')?.addEventListener('click', () => {
    readEditors();
    persist();
    render();
  });

  document.querySelector<HTMLButtonElement>('#baseline')?.addEventListener('click', () => {
    readEditors();
    state.baseline = paginate(currentInput());
    persist();
    render();
  });

  document.querySelector<HTMLButtonElement>('#reset')?.addEventListener('click', () => {
    const fresh = initialState();
    state.paragraphsText = fresh.paragraphsText;
    state.footnotesText = fresh.footnotesText;
    state.linesPerPage = fresh.linesPerPage;
    state.oldStartsText = fresh.oldStartsText;
    state.baseline = null;
    persist();
    render();
  });

  // 行数上限与旧页首改动后立即重排，便于边改边看
  for (const id of ['#linesPerPage', '#oldStarts'] as const) {
    document.querySelector<HTMLInputElement>(id)?.addEventListener('change', () => {
      readEditors();
      persist();
      render();
    });
  }

  // 试排页卡片上的「选作底稿」
  document.querySelectorAll<HTMLButtonElement>('.select-draft[data-select-draft]').forEach((btn) => {
    btn.addEventListener('click', () => selectDraft(Number(btn.dataset.selectDraft)));
  });

  bindAnnotationEvents();
}

/* ------------------------------------------------------- 旁栏批注交互 */

function scrollBenchIntoView(): void {
  const bench = document.querySelector<HTMLElement>('#marginBench');
  if (bench && typeof bench.scrollIntoView === 'function') {
    bench.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function selectDraft(pageNumber: number): void {
  if (!latestLayout) return;
  const page = latestLayout.result.pages.find((p) => p.number === pageNumber);
  if (!page || !pageCanBeDraft(page)) {
    showBenchStatus(
      'error',
      `第 ${pageNumber} 页不能作底稿：须未超每页行数上限，且总行数不超过 ${MAX_DRAFT_CAPACITY} 行。`,
    );
    return;
  }
  const capacity = draftCapacityFor(latestLayout.input.linesPerPage);
  annotation.draft = buildBaseDraft(page, latestLayout.input.footnotes, capacity);
  annotation.status = {
    kind: 'ok',
    text: `已把试排第 ${page.number} 页快照为底稿：标出 ${annotation.draft.lines.length} 个正文/脚注行号，旁栏容量 ${capacity} 行。之后继续试排不影响这张底稿。`,
  };
  const frozen = recomputeAnnotation(annotation);
  persistAnnotation();
  render();
  if (frozen) {
    // 换底稿后旧批注可能产生冲突，冲突面板已在渲染中给出原因
  }
  scrollBenchIntoView();
}

function addComment(): void {
  const draft = annotation.draft;
  if (!draft) return;
  const anchorRaw = document.querySelector<HTMLInputElement>('#newAnchor')?.value.trim() ?? '';
  const textRaw = document.querySelector<HTMLTextAreaElement>('#newCommentText')?.value ?? '';
  const fixedRaw = document.querySelector<HTMLInputElement>('#newFixedStart')?.value.trim() ?? '';
  annotation.form = { anchor: anchorRaw, text: textRaw, fixed: fixedRaw };

  const anchor = Number(anchorRaw);
  if (!Number.isInteger(anchor) || anchor < 1 || anchor > draft.lines.length) {
    showBenchStatus('error', `所指行号须是 1–${draft.lines.length} 之间的整数（底稿共 ${draft.lines.length} 行）。`);
    return;
  }
  const textLines = parseCommentLines(textRaw);
  if (textLines.length === 0) {
    showBenchStatus('error', '批注文字不能为空：每行写一条已断好的批注行。');
    return;
  }
  let fixedStart: number | null = null;
  if (fixedRaw !== '') {
    fixedStart = Number(fixedRaw);
    if (!Number.isInteger(fixedStart) || fixedStart < 1) {
      showBenchStatus('error', '固定起始行须是不小于 1 的整数；留空表示自动摆放。');
      return;
    }
  }
  if (annotation.comments.length >= MAX_MARGIN_COMMENTS) {
    showBenchStatus('error', `最多登记 ${MAX_MARGIN_COMMENTS} 条批注；请先删除已有批注。`);
    return;
  }

  const id = `mc-${Date.now().toString(36)}-${annotation.nextSeq}`;
  annotation.comments.push({ id, seq: annotation.nextSeq, anchor, textLines, fixedStart });
  annotation.nextSeq += 1;
  annotation.form = { anchor: '', text: '', fixed: '' };
  const frozen = recomputeAnnotation(annotation);
  persistAnnotation();
  annotation.status = frozen
    ? {
        kind: 'error',
        text: '新批注的固定位置存在冲突，旁栏保持上一次有效排法；请看上方原因并调整。',
      }
    : {
        kind: 'ok',
        text: `已登记第 ${annotation.nextSeq} 条批注（共 ${annotation.comments.length}/${MAX_MARGIN_COMMENTS}），旁栏已重新摆放。`,
      };
  render();
}

function commentItemElement(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.comment-item[data-comment-id="${id}"]`);
}

function saveComment(id: string): void {
  const draft = annotation.draft;
  const comment = annotation.comments.find((c) => c.id === id);
  const item = commentItemElement(id);
  if (!draft || !comment || !item) return;

  const anchorRaw = item.querySelector<HTMLInputElement>('[data-edit-anchor]')?.value.trim() ?? '';
  const textRaw = item.querySelector<HTMLTextAreaElement>('[data-edit-text]')?.value ?? '';
  const fixedRaw = item.querySelector<HTMLInputElement>('[data-edit-fixed]')?.value.trim() ?? '';

  const anchor = Number(anchorRaw);
  if (!Number.isInteger(anchor) || anchor < 1 || anchor > draft.lines.length) {
    showBenchStatus('error', `第 ${comment.seq + 1} 条：所指行号须是 1–${draft.lines.length} 的整数。`);
    return;
  }
  const textLines = parseCommentLines(textRaw);
  if (textLines.length === 0) {
    showBenchStatus('error', `第 ${comment.seq + 1} 条：批注文字不能为空。`);
    return;
  }
  let fixedStart: number | null = null;
  if (fixedRaw !== '') {
    fixedStart = Number(fixedRaw);
    if (!Number.isInteger(fixedStart) || fixedStart < 1) {
      showBenchStatus('error', `第 ${comment.seq + 1} 条：固定起始行须是不小于 1 的整数，或留空解除固定。`);
      return;
    }
  }

  comment.anchor = anchor;
  comment.textLines = textLines;
  comment.fixedStart = fixedStart;

  const frozen = recomputeAnnotation(annotation);
  persistAnnotation();
  if (frozen) {
    annotation.status = {
      kind: 'error',
      text: `第 ${comment.seq + 1} 条修改已记录；固定批注越界/重叠/乱序，旁栏照留上一次排法与原文，请看原因后调整。`,
    };
  } else {
    annotation.status = { kind: 'ok', text: `第 ${comment.seq + 1} 条批注的修改已保存并重新摆放。` };
  }
  render();
}

function unfixComment(id: string): void {
  const comment = annotation.comments.find((c) => c.id === id);
  if (!comment) return;
  comment.fixedStart = null;
  const frozen = recomputeAnnotation(annotation);
  persistAnnotation();
  annotation.status = frozen
    ? { kind: 'error', text: '解除固定后仍有固定批注冲突，旁栏维持原排法，请看原因。' }
    : { kind: 'ok', text: `第 ${comment.seq + 1} 条已解除固定，改回自动摆放。` };
  render();
}

function deleteComment(id: string): void {
  const index = annotation.comments.findIndex((c) => c.id === id);
  if (index < 0) return;
  const [removed] = annotation.comments.splice(index, 1);
  const frozen = recomputeAnnotation(annotation);
  persistAnnotation();
  annotation.status = frozen
    ? { kind: 'error', text: `已删除第 ${removed.seq + 1} 条；仍有固定批注冲突，旁栏维持原排法。` }
    : { kind: 'info', text: `已删除第 ${removed.seq + 1} 条批注，旁栏已重新摆放。` };
  render();
}

function clearDraft(): void {
  annotation.draft = null;
  annotation.comments = [];
  annotation.nextSeq = 0;
  annotation.applied = null;
  annotation.conflicts = [];
  annotation.issues = [];
  annotation.form = { anchor: '', text: '', fixed: '' };
  annotation.status = { kind: 'info', text: '已清除底稿与全部批注；可重新从试排页选一张底稿。' };
  persistAnnotation();
  render();
}

function bindAnnotationEvents(): void {
  const bench = document.querySelector<HTMLElement>('#marginBench');
  if (!bench) return;

  bench.querySelector<HTMLButtonElement>('#addComment')?.addEventListener('click', addComment);
  bench
    .querySelectorAll<HTMLButtonElement>('[data-action="save-comment"]')
    .forEach((btn) => btn.addEventListener('click', () => saveComment(btn.dataset.commentId ?? '')));
  bench
    .querySelectorAll<HTMLButtonElement>('[data-action="unfix-comment"]')
    .forEach((btn) => btn.addEventListener('click', () => unfixComment(btn.dataset.commentId ?? '')));
  bench
    .querySelectorAll<HTMLButtonElement>('[data-action="delete-comment"]')
    .forEach((btn) => btn.addEventListener('click', () => deleteComment(btn.dataset.commentId ?? '')));
  bench
    .querySelector<HTMLButtonElement>('[data-action="clear-draft"]')
    ?.addEventListener('click', clearDraft);

  // 行号/固定行输入框里回车直接登记；批注文字框回车保留换行
  for (const id of ['#newAnchor', '#newFixedStart'] as const) {
    bench.querySelector<HTMLInputElement>(id)?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        addComment();
      }
    });
  }
}

render();
