// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';

async function mount(): Promise<void> {
  localStorage.clear();
  document.body.innerHTML = '<div id="app"></div>';
  const vitest = await import('vitest');
  vitest.vi.resetModules();
  await import('./app');
}

function q<T extends Element>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`缺少元素：${selector}`);
  return el;
}

function qa<T extends Element>(selector: string): T[] {
  return [...document.querySelectorAll<T>(selector)];
}

async function addComment(anchor: number | string, text: string, fixed = ''): Promise<void> {
  q<HTMLInputElement>('#newAnchor').value = String(anchor);
  q<HTMLTextAreaElement>('#newCommentText').value = text;
  q<HTMLInputElement>('#newFixedStart').value = fixed;
  q<HTMLButtonElement>('#addComment').click();
}

describe('旁栏批注台页面', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="app"></div>';
  });

  it('初始显示选底稿提示；选第 1 页后标出 11 个正文/脚注连续行号，旁栏容量 12', async () => {
    await mount();
    expect(q('#marginBench.bench--empty')).toBeTruthy();
    expect(qa('.draft-line')).toHaveLength(0);

    const btn = q<HTMLButtonElement>('.select-draft[data-select-draft="1"]');
    expect(btn.disabled).toBe(false);
    btn.click();

    const lines = qa<HTMLElement>('.draft-line');
    expect(lines).toHaveLength(11); // 正文 7 + 脚注 n1 两行 + n2 两行
    expect(lines.map((l) => l.dataset.lineNo)).toEqual(
      Array.from({ length: 11 }, (_, i) => String(i + 1)),
    );
    expect(qa('.draft-line--body')).toHaveLength(7);
    expect(qa('.draft-line--note')).toHaveLength(4);
    expect(qa('.draft-line--note .draft-owner').map((e) => e.textContent)).toEqual([
      '注 n1',
      '注 n1',
      '注 n2',
      '注 n2',
    ]);
    expect(q('#marginGrid').getAttribute('data-capacity')).toBe('12');
    expect(q('.bench-sub').textContent).toContain('试排第 1 页');
    expect(q('.select-draft[data-select-draft="1"]').classList.contains('select-draft--active')).toBe(true);
  });

  it('登记批注后整条进入旁栏、贴所指行摆放，并在底稿行留下 M 标记', async () => {
    await mount();
    q<HTMLButtonElement>('.select-draft[data-select-draft="1"]').click();
    await addComment(1, '意见第一行\n意见第二行');

    const card = q<HTMLElement>('#marginGrid .mc[data-comment-id]');
    expect(card.getAttribute('data-start')).toBe('1');
    expect(card.getAttribute('data-span')).toBe('2');
    expect(card.getAttribute('data-fixed')).toBe('false');
    expect(card.textContent).toContain('意见第一行');
    expect(card.textContent).toContain('意见第二行');

    const pin = q('.draft-line[data-line-no="1"] .anchor-pin');
    expect(pin.textContent).toContain('M1');
    expect(q('.registry-count').textContent).toContain('1 / 12');
    expect(qa('.comment-item')).toHaveLength(1);
  });

  it('最多登记 12 条；第 13 条被拒绝并提示', async () => {
    await mount();
    q<HTMLButtonElement>('.select-draft[data-select-draft="1"]').click();
    for (let a = 1; a <= 11; a++) {
      await addComment(a, `短意见${a}`);
    }
    await addComment(11, '同行第二条');
    expect(qa('.comment-item')).toHaveLength(12);
    expect(q<HTMLButtonElement>('#addComment').disabled).toBe(true);

    // 表单已满时按钮禁用；绕过禁用态直接派发点击，验证处理函数内的数量护栏
    q<HTMLInputElement>('#newAnchor').value = '1';
    q<HTMLTextAreaElement>('#newCommentText').value = '第十三条';
    q<HTMLButtonElement>('#addComment').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(qa('.comment-item')).toHaveLength(12);
    expect(q('#annotationStatus').textContent).toContain('最多登记 12 条');
  });

  it('题目实测场景：旁栏挤满后把固定批注改长 → 越界提示、原文与排法照留；解除固定后长批注列栏外', async () => {
    await mount();
    q<HTMLButtonElement>('.select-draft[data-select-draft="1"]').click();

    // 11 条单行批注分别指第 1..11 行
    for (let a = 1; a <= 11; a++) {
      await addComment(a, `短意见${a}`);
    }
    // 第 12 条与第 11 条同指第 11 行（登记顺序在后），12 个单行正好挤满 12 行
    await addComment(11, '末条短意见');
    expect(qa('#marginGrid .mc')).toHaveLength(12);

    const lastId = qa<HTMLElement>('.comment-item').at(-1)!.dataset.commentId!;
    let card = q<HTMLElement>(`#marginGrid .mc[data-comment-id="${lastId}"]`);
    expect(card.getAttribute('data-start')).toBe('12');
    expect(card.getAttribute('data-span')).toBe('1');
    expect(card.classList.contains('mc--auto')).toBe(true);

    // 把末条指定固定起始第 12 行（与自动最优位置一致，合法）
    let item = q<HTMLElement>(`.comment-item[data-comment-id="${lastId}"]`);
    q<HTMLInputElement>(`[data-comment-id="${lastId}"] [data-edit-fixed]`).value = '12';
    q<HTMLButtonElement>(`[data-comment-id="${lastId}"] [data-action="save-comment"]`).click();

    item = q<HTMLElement>(`.comment-item[data-comment-id="${lastId}"]`);
    expect(q<HTMLInputElement>(`[data-comment-id="${lastId}"] [data-edit-fixed]`).value).toBe('12');
    card = q<HTMLElement>(`#marginGrid .mc[data-comment-id="${lastId}"]`);
    expect(card.getAttribute('data-fixed')).toBe('true');
    expect(card.getAttribute('data-start')).toBe('12');

    // 旁栏已挤满；把这条固定批注改长为 4 行，起始仍是 12 → 占到第 15 行，越界
    q<HTMLTextAreaElement>(`[data-comment-id="${lastId}"] [data-edit-text]`).value =
      '长一\n长二\n长三\n长四';
    q<HTMLButtonElement>(`[data-comment-id="${lastId}"] [data-action="save-comment"]`).click();

    // 提示原因（越界）
    const conflict = q('.margin-conflict');
    expect(conflict.textContent).toContain('固定批注越界');
    expect(conflict.textContent).toContain('超出旁栏容量 12');
    expect(conflict.textContent).toContain('占到第 15 行');
    expect(q('.margin-conflicts-title').textContent).toContain('保持上一次有效排法');

    // 原排法照留：旁栏里这条仍是旧的 1 行卡片、旧文字与第 12 行起始
    card = q<HTMLElement>(`#marginGrid .mc[data-comment-id="${lastId}"]`);
    expect(card.getAttribute('data-start')).toBe('12');
    expect(card.getAttribute('data-span')).toBe('1');
    expect(card.textContent).toContain('末条短意见');
    expect(card.textContent).not.toContain('长一');

    // 登记表里保留改后的长文字，并标出冲突
    item = q<HTMLElement>(`.comment-item[data-comment-id="${lastId}"]`);
    expect(item.classList.contains('comment-item--conflict')).toBe(true);
    expect(q<HTMLTextAreaElement>(`[data-comment-id="${lastId}"] [data-edit-text]`).value).toContain('长四');
    expect(item.querySelector('.ci-reason')?.textContent).toContain('越界');

    // 解除固定 → 重新求解：11 条短批注占满 1..11 行（距离和 0），4 行长批注放不下，列旁栏下方
    q<HTMLButtonElement>(`[data-comment-id="${lastId}"] [data-action="unfix-comment"]`).click();
    expect(document.querySelector('.margin-conflicts')).toBeNull();
    expect(qa('#marginGrid .mc')).toHaveLength(11);
    expect(q('.margin-unplaced h3').textContent).toContain('1 条');
    const stack = q<HTMLElement>(`.mc--stack[data-comment-id="${lastId}"]`);
    expect(stack.textContent).toContain('长四');
    expect(document.querySelector(`#marginGrid .mc[data-comment-id="${lastId}"]`)).toBeNull();
    // 解除后登记表不再有冲突样式与「解除固定」按钮
    item = q<HTMLElement>(`.comment-item[data-comment-id="${lastId}"]`);
    expect(item.classList.contains('comment-item--conflict')).toBe(false);
    expect(item.querySelector('[data-action="unfix-comment"]')).toBeNull();
  });

  it('新登记的固定行越界时同样提示并保留旧排法', async () => {
    await mount();
    q<HTMLButtonElement>('.select-draft[data-select-draft="1"]').click();
    await addComment(1, '第一条', '20'); // 固定第 20 行，容量 12
    expect(q('.margin-conflict').textContent).toContain('固定批注越界');
    expect(q('.margin-conflict').textContent).toContain('固定起始第 20 行');
    expect(qa('.comment-item')).toHaveLength(1);
    expect(q(`.comment-item[data-comment-id]`).classList.contains('comment-item--conflict')).toBe(true);
  });

  it('选定底稿后继续改注、重新试排（6→7 页），批注仍对着原快照底稿', async () => {
    await mount();
    q<HTMLButtonElement>('.select-draft[data-select-draft="1"]').click();
    await addComment(3, '对着底稿的批注');

    const notes = q<HTMLTextAreaElement>('#footnotes');
    notes.value = notes.value.replace(/n1 \| .*/, 'n1 | 一 / 二 / 三 / 四 / 五');
    q<HTMLButtonElement>('#layout').click();

    expect(qa('.page')).toHaveLength(7);
    // 底稿快照不变：仍是 11 行，n1 旧两行文字仍在第 8、9 编号行
    const lines = qa<HTMLElement>('.draft-line');
    expect(lines).toHaveLength(11);
    expect(q('.draft-line[data-line-no="8"]').textContent).toContain('活字本指十六世纪');
    expect(q('.draft-line[data-line-no="9"]').textContent).toContain('此处据旧稿页边补注整理。');
    // 批注仍在原位置
    const card = q<HTMLElement>('#marginGrid .mc[data-comment-id]');
    expect(card.getAttribute('data-start')).toBe('3');
    expect(card.textContent).toContain('对着底稿的批注');
  });

  it('超限页的「选作底稿」按钮禁用', async () => {
    await mount();
    const notes = q<HTMLTextAreaElement>('#footnotes');
    notes.value = notes.value.replace(
      /n1 \| .*/,
      'n1 | 一 / 二 / 三 / 四 / 五 / 六 / 七 / 八',
    );
    q<HTMLButtonElement>('#layout').click();

    const overflowPage = q<HTMLElement>('.page--overflow');
    const btn = overflowPage.querySelector<HTMLButtonElement>('.select-draft')!;
    expect(btn.disabled).toBe(true);
    expect(btn.title).toContain('不能作底稿');
    expect(q('#marginBench.bench--empty')).toBeTruthy();
  });

  it('批注台（底稿与批注）存入 localStorage', async () => {
    await mount();
    q<HTMLButtonElement>('.select-draft[data-select-draft="1"]').click();
    await addComment(3, '持久化的意见');
    const raw = localStorage.getItem('proof-margin-v1') ?? '';
    expect(raw).toContain('持久化的意见');
    expect(raw).toContain('"capacity":12');
    expect(raw).toContain('"sourcePage":1');
  });
});
