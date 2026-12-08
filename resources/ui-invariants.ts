import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Locator, type Page, type Response } from "@playwright/test";

export interface BoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ClipAuditResult {
  visibleRatio: number;
  clippedBy: string[];
}

export interface ContrastResult {
  fg: string;
  bg: string;
  ratio: number;
  fontSizePx: number;
  isLargeText: boolean;
  passAA: boolean;
}

export interface RawI18nOptions {
  /** 业务自定义的 i18n 命名空间前缀，如 ["common", "errors", "nav"] */
  prefixes?: string[];
  /** 自定义正则，匹配到即视为裸露翻译键 */
  customPattern?: RegExp;
  /** 允许忽略的文本匹配正则列表 */
  ignorePatterns?: RegExp[];
}

export interface ErrorCollectorOptions {
  /** 是否将 HTTP >= 400 响应计入失败集合（默认 true） */
  trackHttpErrors?: boolean;
  /** 允许放行的 console / network 错误正则 */
  ignorePatterns?: RegExp[];
}

export interface PageErrorCollector {
  pageErrors: string[];
  consoleErrors: string[];
  httpErrors: Array<{ url: string; status: number }>;
  assertClean: (label?: string) => void;
  dispose: () => void;
}

const DEFAULT_IGNORED_TLD_RE =
  /\.(?:com|org|net|io|dev|cn|app|mjs|cjs|ts|tsx|js|jsx|json|md|yml|yaml|css|scss|png|jpg|svg|pdf|zip)$/i;

/** 解析审计截图落盘目录，默认写入隔离临时目录 */
export function resolveAuditScreenshotDir(customDir?: string): string {
  if (customDir?.trim()) return path.resolve(customDir.trim());
  const fromEnv = process.env.TEST_AUDIT_SCREENSHOT_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.tmpdir(), "test-catalog-audit-screenshots");
}

/** 校验两个矩形包围盒之间不存在超过容差的重叠区域 */
export function assertNoOverlap(
  a: BoxRect,
  b: BoxRect,
  label: string,
  tolerancePx = 1
): void {
  const overlapW = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const overlapH = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (overlapW > tolerancePx && overlapH > tolerancePx) {
    throw new Error(
      `[UI重叠] ${label}: overlap=${overlapW.toFixed(1)}x${overlapH.toFixed(1)}px ` +
        `A=${JSON.stringify(a)} B=${JSON.stringify(b)}`
    );
  }
}

/** 校验一组兄弟控件彼此之间不发生布局重叠 */
export async function assertSiblingsNoOverlap(
  locators: Locator,
  label: string,
  tolerancePx = 1
): Promise<void> {
  const count = await locators.count();
  const boxes: Array<{ idx: number; box: BoxRect; text: string }> = [];
  for (let i = 0; i < count; i += 1) {
    const item = locators.nth(i);
    if (!(await item.isVisible().catch(() => false))) continue;
    const box = await item.boundingBox();
    if (!box || box.width <= 0 || box.height <= 0) continue;
    const text = ((await item.innerText().catch(() => "")) || "").trim().slice(0, 40);
    boxes.push({ idx: i, box, text });
  }
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      assertNoOverlap(
        boxes[i].box,
        boxes[j].box,
        `${label} (#${boxes[i].idx} "${boxes[i].text}" vs #${boxes[j].idx} "${boxes[j].text}")`,
        tolerancePx
      );
    }
  }
}

/** 校验弹窗、菜单或控件四边完整落入当前视口范围内 */
export async function assertWithinViewport(
  page: Page,
  locator: Locator,
  label: string,
  tolerancePx = 2
): Promise<void> {
  const box = await locator.boundingBox();
  expect(box, `${label} 必须具备有效渲染尺寸`).not.toBeNull();
  if (!box) return;
  const vp = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight
  }));
  expect(box.x, `${label} 左边界超出视口`).toBeGreaterThanOrEqual(-tolerancePx);
  expect(box.y, `${label} 顶边界超出视口`).toBeGreaterThanOrEqual(-tolerancePx);
  expect(box.x + box.width, `${label} 右边界溢出视口`).toBeLessThanOrEqual(vp.width + tolerancePx);
  expect(box.y + box.height, `${label} 底边界溢出视口`).toBeLessThanOrEqual(
    vp.height + tolerancePx
  );
}

/** 校验页面或指定容器不存在意外水平滚动条溢出 */
export async function assertNoHorizontalOverflow(
  page: Page,
  label: string,
  tolerancePx = 2,
  container?: Locator
): Promise<void> {
  const metrics = container
    ? await container.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth
      }))
    : await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      }));

  expect(
    metrics.scrollWidth - metrics.clientWidth,
    `${label} 出现水平溢出 (scrollWidth=${metrics.scrollWidth}, clientWidth=${metrics.clientWidth})`
  ).toBeLessThanOrEqual(tolerancePx);
}

/** 校验页面不存在未翻译 i18n Key、未替换模板占位符或 [object Object] */
export async function assertNoRawI18nKeys(
  page: Page,
  label: string,
  options: RawI18nOptions = {}
): Promise<void> {
  const prefixGroup =
    options.prefixes && options.prefixes.length > 0
      ? options.prefixes.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
      : "";
  const customSource = options.customPattern?.source ?? "";
  const ignoreSources = (options.ignorePatterns ?? []).map((re) => re.source);

  const leaked = await page.evaluate(
    ({ prefixGroup: pg, customSource: cs, ignoreSources: ig, ignoredTldSource }) => {
      const text = document.body?.innerText || "";
      const hits = new Set<string>();
      const ignoreRes = ig.map((s) => new RegExp(s, "i"));
      const tldRe = new RegExp(ignoredTldSource, "i");
      const shouldIgnore = (token: string): boolean => ignoreRes.some((re) => re.test(token));

      if (text.includes("[object Object]")) {
        hits.add("[object Object]");
      }
      const mustache = text.match(/\{\{[a-zA-Z0-9_.-]+\}\}/g) ?? [];
      for (const m of mustache) {
        if (!shouldIgnore(m)) hits.add(m);
      }

      if (pg) {
        const prefixRe = new RegExp(`\\b(?:${pg})\\.[a-z0-9_.-]+\\b`, "gi");
        for (const m of text.match(prefixRe) ?? []) {
          if (!shouldIgnore(m)) hits.add(m);
        }
      } else {
        const genericThreePart = /\b[a-z][a-zA-Z0-9_-]{1,20}\.[a-z][a-zA-Z0-9_-]{1,24}\.[a-z][a-zA-Z0-9_-]{1,32}\b/g;
        for (const m of text.match(genericThreePart) ?? []) {
          if (!tldRe.test(m) && !shouldIgnore(m)) hits.add(m);
        }
      }

      if (cs) {
        const customRe = new RegExp(cs, "g");
        for (const m of text.match(customRe) ?? []) {
          if (!shouldIgnore(m)) hits.add(m);
        }
      }
      return [...hits].slice(0, 12);
    },
    {
      prefixGroup,
      customSource,
      ignoreSources,
      ignoredTldSource: DEFAULT_IGNORED_TLD_RE.source
    }
  );

  expect(leaked, `${label} 检测到裸露翻译键或未解析文本: ${leaked.join(", ")}`).toEqual([]);
}

/** 校验组件坐标在状态切换前后保持稳定（防止激活跳位） */
export function assertBoundingBoxStable(
  before: BoxRect,
  after: BoxRect,
  maxDeltaPx: number,
  label: string
): void {
  const dx = Math.abs(before.x - after.x);
  const dy = Math.abs(before.y - after.y);
  const dw = Math.abs(before.width - after.width);
  const dh = Math.abs(before.height - after.height);
  if (dx > maxDeltaPx || dy > maxDeltaPx || dw > maxDeltaPx || dh > maxDeltaPx) {
    throw new Error(
      `[布局跳位] ${label}: dx=${dx.toFixed(1)}, dy=${dy.toFixed(1)}, dw=${dw.toFixed(1)}, dh=${dh.toFixed(1)} ` +
        `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`
    );
  }
}

/** 保存全窗取证截图并返回绝对路径（供后续人工目视审图核查） */
export async function captureAuditScreenshot(
  page: Page,
  fileName: string,
  outputDir?: string
): Promise<string> {
  const targetDir = resolveAuditScreenshotDir(outputDir);
  fs.mkdirSync(targetDir, { recursive: true });
  const safeName = fileName.endsWith(".png") ? fileName : `${fileName}.png`;
  const targetPath = path.join(targetDir, safeName);
  await page.screenshot({ path: targetPath, animations: "disabled" });
  return targetPath;
}

/**
 * 校验元素未被祖先 overflow 容器或 transform/will-change 包含块裁切。
 * 按 CSS fixed/absolute 包含块规则穿透计算最终可视面积比例。
 */
export async function assertNotClippedByOverflowAncestor(
  page: Page,
  locator: Locator,
  label: string,
  minVisibleRatio = 0.95
): Promise<ClipAuditResult> {
  const handle = await locator.elementHandle();
  expect(handle, `${label} 未挂载或找不到 DOM 元素`).not.toBeNull();

  const audit = await page.evaluate((el) => {
    if (!el || !(el instanceof HTMLElement || el instanceof SVGElement)) {
      return { visibleRatio: 0, rect: null, clippedRect: null, clippedBy: ["not-element"] };
    }
    const r = el.getBoundingClientRect();
    const area = Math.max(0, r.width) * Math.max(0, r.height);
    if (area <= 0) {
      return {
        visibleRatio: 0,
        rect: { x: r.left, y: r.top, w: r.width, h: r.height },
        clippedRect: { x: r.left, y: r.top, w: 0, h: 0 },
        clippedBy: ["zero-size"]
      };
    }

    let left = Math.max(0, r.left);
    let top = Math.max(0, r.top);
    let right = Math.min(window.innerWidth, r.right);
    let bottom = Math.min(window.innerHeight, r.bottom);
    const clippedBy: string[] = [];

    if (left > r.left + 1 || top > r.top + 1 || right < r.right - 1 || bottom < r.bottom - 1) {
      clippedBy.push(`viewport(${window.innerWidth}x${window.innerHeight})`);
    }

    const isContainingBlockForFixed = (cs: CSSStyleDeclaration): boolean => {
      if (cs.transform && cs.transform !== "none") return true;
      if (cs.perspective && cs.perspective !== "none") return true;
      if (cs.filter && cs.filter !== "none") return true;
      if (cs.backdropFilter && cs.backdropFilter !== "none") return true;
      if (cs.contain && /\b(layout|paint|strict|content)\b/.test(cs.contain)) return true;
      if (
        cs.willChange &&
        /\b(transform|perspective|filter|backdrop-filter)\b/.test(cs.willChange)
      ) {
        return true;
      }
      return false;
    };

    let skipNonFixedCb = getComputedStyle(el).position === "fixed";
    let cur: HTMLElement | null = el.parentElement;
    while (cur && cur !== document.documentElement) {
      const cs = getComputedStyle(cur);
      const isCbForFixed = isContainingBlockForFixed(cs);
      if (skipNonFixedCb) {
        if (isCbForFixed) {
          skipNonFixedCb = cs.position === "fixed";
        } else {
          cur = cur.parentElement;
          continue;
        }
      }
      const clipsX =
        cs.overflowX === "hidden" ||
        cs.overflowX === "clip" ||
        cs.overflowX === "auto" ||
        cs.overflowX === "scroll";
      const clipsY =
        cs.overflowY === "hidden" ||
        cs.overflowY === "clip" ||
        cs.overflowY === "auto" ||
        cs.overflowY === "scroll";
      if (clipsX || clipsY) {
        const ar = cur.getBoundingClientRect();
        const nl = clipsX ? Math.max(left, ar.left) : left;
        const nt = clipsY ? Math.max(top, ar.top) : top;
        const nr = clipsX ? Math.min(right, ar.right) : right;
        const nb = clipsY ? Math.min(bottom, ar.bottom) : bottom;
        if (nl > left + 0.5 || nt > top + 0.5 || nr < right - 0.5 || nb < bottom - 0.5) {
          const testId = cur.getAttribute("data-testid");
          const tag = `${cur.tagName.toLowerCase()}${testId ? `[${testId}]` : ""}(${cs.overflowX}/${cs.overflowY})`;
          clippedBy.push(tag);
        }
        left = nl;
        top = nt;
        right = nr;
        bottom = nb;
      }
      if (cs.position === "fixed") {
        skipNonFixedCb = true;
      }
      cur = cur.parentElement;
    }

    const visW = Math.max(0, right - left);
    const visH = Math.max(0, bottom - top);
    return {
      visibleRatio: (visW * visH) / area,
      rect: { x: r.left, y: r.top, w: r.width, h: r.height },
      clippedRect: { x: left, y: top, w: visW, h: visH },
      clippedBy
    };
  }, handle!);

  expect(
    audit.visibleRatio,
    `[裁切缺陷] ${label}: 可见比例 ${(audit.visibleRatio * 100).toFixed(1)}% < ${(minVisibleRatio * 100).toFixed(1)}%，` +
      `裁切来源=${JSON.stringify(audit.clippedBy)}，rect=${JSON.stringify(audit.rect)}，clipped=${JSON.stringify(audit.clippedRect)}`
  ).toBeGreaterThanOrEqual(minVisibleRatio);

  return { visibleRatio: audit.visibleRatio, clippedBy: audit.clippedBy };
}

/** 计算文本前景色与沿祖先合成背景色之间的 WCAG 2.1 对比度 */
export async function measureElementContrast(
  page: Page,
  locator: Locator
): Promise<ContrastResult> {
  const handle = await locator.elementHandle();
  expect(handle, "measureElementContrast: 找不到目标元素").not.toBeNull();
  return await page.evaluate((el) => {
    const parseRgba = (color: string): [number, number, number, number] => {
      const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(
        color
      );
      if (!m) return [0, 0, 0, 0];
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
    };
    const compositeOver = (
      top: [number, number, number, number],
      bottom: [number, number, number, number]
    ): [number, number, number, number] => {
      const a = top[3] + bottom[3] * (1 - top[3]);
      if (a <= 0) return [0, 0, 0, 0];
      return [
        (top[0] * top[3] + bottom[0] * bottom[3] * (1 - top[3])) / a,
        (top[1] * top[3] + bottom[1] * bottom[3] * (1 - top[3])) / a,
        (top[2] * top[3] + bottom[2] * bottom[3] * (1 - top[3])) / a,
        a
      ];
    };
    const luminance = (rgb: [number, number, number, number]): number => {
      const ch = [rgb[0], rgb[1], rgb[2]].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    };

    const cs = getComputedStyle(el as Element);
    const fgRaw = parseRgba(cs.color);
    const layers: Array<[number, number, number, number]> = [];
    let cur: Element | null = el as Element;
    while (cur) {
      const bg = parseRgba(getComputedStyle(cur).backgroundColor);
      if (bg[3] > 0) layers.push(bg);
      cur = cur.parentElement;
    }
    let resolvedBg: [number, number, number, number] = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i -= 1) {
      resolvedBg = compositeOver(layers[i], resolvedBg);
    }
    const resolvedFg = fgRaw[3] < 1 ? compositeOver(fgRaw, resolvedBg) : fgRaw;
    const l1 = luminance(resolvedFg);
    const l2 = luminance(resolvedBg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const fontSizePx = parseFloat(cs.fontSize) || 14;
    const fw = parseInt(cs.fontWeight, 10) || 400;
    const isLargeText = fontSizePx >= 24 || (fontSizePx >= 18.66 && fw >= 700);
    const threshold = isLargeText ? 3.0 : 4.5;
    return {
      fg: cs.color,
      bg: `rgb(${Math.round(resolvedBg[0])}, ${Math.round(resolvedBg[1])}, ${Math.round(resolvedBg[2])})`,
      ratio: Number(ratio.toFixed(2)),
      fontSizePx,
      isLargeText,
      passAA: ratio >= threshold
    };
  }, handle!);
}

/** 断言元素满足 WCAG AA 对比度门禁 */
export async function assertElementContrastAA(
  page: Page,
  locator: Locator,
  label: string
): Promise<ContrastResult> {
  const res = await measureElementContrast(page, locator);
  const required = res.isLargeText ? 3.0 : 4.5;
  expect(
    res.passAA,
    `[对比度不足] ${label}: ratio=${res.ratio}:1 < ${required}:1 (fg=${res.fg}, bg=${res.bg}, size=${res.fontSizePx}px)`
  ).toBe(true);
  return res;
}

/** 校验一组同级交互控件不存在宽度坍塌（<=2px）、被裁切或互相重叠 */
export async function assertNoHorizontalClipOrZeroWidth(
  page: Page,
  locators: Locator,
  label: string,
  tolerancePx = 2
): Promise<void> {
  await assertSiblingsNoOverlap(locators, label, tolerancePx);
  const count = await locators.count();
  for (let i = 0; i < count; i += 1) {
    const item = locators.nth(i);
    if (!(await item.isVisible().catch(() => false))) continue;
    const box = await item.boundingBox();
    expect(box, `${label} #${i} 缺少 boundingBox`).not.toBeNull();
    expect(box!.width, `${label} #${i} 宽度塌陷为 <= 2px`).toBeGreaterThan(2);
    await assertNotClippedByOverflowAncestor(page, item, `${label} #${i}`, 0.9);
  }
}

/** 挂载页面异常、Console Error 与失败 HTTP 响应收集器 */
export function attachErrorCollectors(
  page: Page,
  options: ErrorCollectorOptions = {}
): PageErrorCollector {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const httpErrors: Array<{ url: string; status: number }> = [];
  const trackHttp = options.trackHttpErrors !== false;
  const ignores = options.ignorePatterns ?? [];
  const isIgnored = (text: string): boolean => ignores.some((re) => re.test(text));

  const onPageError = (err: Error) => {
    const msg = err.stack || err.message || String(err);
    if (!isIgnored(msg)) pageErrors.push(msg);
  };
  const onConsole = (msg: { type: () => string; text: () => string }) => {
    if (msg.type() !== "error") return;
    const txt = msg.text();
    if (!isIgnored(txt)) consoleErrors.push(txt);
  };
  const onResponse = (res: Response) => {
    if (!trackHttp) return;
    if (res.status() >= 400) {
      const url = res.url();
      if (!isIgnored(`${res.status()} ${url}`)) {
        httpErrors.push({ url, status: res.status() });
      }
    }
  };

  page.on("pageerror", onPageError);
  page.on("console", onConsole);
  page.on("response", onResponse);

  return {
    pageErrors,
    consoleErrors,
    httpErrors,
    assertClean: (label = "page") => {
      expect(pageErrors, `${label} 出现未捕获 pageerror`).toEqual([]);
      expect(consoleErrors, `${label} 出现 console.error`).toEqual([]);
      expect(httpErrors, `${label} 出现 HTTP >= 400 响应`).toEqual([]);
    },
    dispose: () => {
      page.off("pageerror", onPageError);
      page.off("console", onConsole);
      page.off("response", onResponse);
    }
  };
}
