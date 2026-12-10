import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 轻量结构化浏览器接口契约（零外部包依赖，严格类型下完全兼容 Playwright Page/Locator） */
export interface BoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LocatorLike {
  count(): Promise<number>;
  nth(index: number): LocatorLike;
  isVisible(): Promise<boolean>;
  boundingBox(): Promise<BoxRect | null>;
  innerText(): Promise<string>;
  evaluate<R>(fn: (el: any) => R | Promise<R>): Promise<R>;
  evaluate<R, Arg>(fn: (el: any, arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
}

export interface ResponseLike {
  status(): number;
  url(): string;
}

export interface RequestLike {
  url(): string;
  failure(): { errorText?: string } | null;
}

export interface ConsoleMessageLike {
  type(): string;
  text(): string;
}

export interface PageLike {
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<R, Arg>(fn: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
  screenshot(options?: {
    path?: string;
    animations?: "disabled" | "allow";
    fullPage?: boolean;
  }): Promise<unknown>;
  on(event: any, listener: (...args: any[]) => void): unknown;
  off(event: any, listener: (...args: any[]) => void): unknown;
}

export interface ClipAuditResult {
  visibleRatio: number;
  clippedBy: string[];
}

export interface ClipAuditOptions {
  /** 最低可视面积比例阈值，默认 0.95 */
  minVisibleRatio?: number;
  /** 是否同时执行 elementsFromPoint 遮挡检查，默认 false */
  checkOcclusion?: boolean;
  /** 是否裁剪当前视口边界（长页面测试位于滚动区下方的正常元素时可传 false），默认 true */
  checkViewport?: boolean;
}

export interface OcclusionAuditOptions {
  /** 允许的最高采样点遮挡比例，默认 0.4（且中心点被遮挡即直接判失败） */
  maxCoveredRatio?: number;
}

export interface OcclusionResult {
  obscured: boolean;
  centerBlocked: boolean;
  coveredRatio: number;
  blockers: string[];
}

export interface ContrastResult {
  fg: string;
  bg: string;
  ratio: number;
  fontSizePx: number;
  isLargeText: boolean;
  passAA: boolean;
  effectiveOpacity: number;
  hasBackgroundImage: boolean;
}

export interface RawI18nOptions {
  /** 业务自定义的 i18n 命名空间前缀，如 ["common", "errors", "nav"] */
  prefixes?: string[];
  /** 自定义正则，匹配到即视为裸露翻译键 */
  customPattern?: RegExp;
  /** 允许忽略的文本匹配正则列表 */
  ignorePatterns?: RegExp[];
  /** 是否启用通用三段点号正则（默认 false，防止误杀代码片段与域名） */
  enableGenericPattern?: boolean;
  /** 是否同步扫描可见控件的 placeholder / aria-label / title 属性，默认 true */
  checkAttributes?: boolean;
}

export interface ErrorCollectorOptions {
  /** 是否将 HTTP >= 400 响应计入失败集合（默认 true） */
  trackHttpErrors?: boolean;
  /** 是否将 requestfailed 网络断连/CORS 计入失败集合（默认 true） */
  trackRequestFailures?: boolean;
  /** 允许放行的 console / network 错误正则 */
  ignorePatterns?: RegExp[];
}

export interface PageErrorCollector {
  pageErrors: string[];
  consoleErrors: string[];
  httpErrors: Array<{ url: string; status: number }>;
  requestFailures: Array<{ url: string; reason: string }>;
  assertClean: (label?: string) => void;
  dispose: () => void;
}

export interface AuditTarget {
  locator: LocatorLike;
  label: string;
  checkClip?: boolean;
  checkContrast?: boolean;
  checkViewport?: boolean;
  checkOcclusion?: boolean;
  clipOptions?: ClipAuditOptions;
}

export interface PageAuditOptions {
  label?: string;
  overflowContainers?: Array<{ locator?: LocatorLike; label: string; tolerancePx?: number }>;
  siblingGroups?: Array<{ locator: LocatorLike; label: string; tolerancePx?: number }>;
  targets?: AuditTarget[];
  checkI18n?: boolean;
  i18nOptions?: RawI18nOptions;
  errorCollector?: PageErrorCollector;
}

export interface PageAuditViolation {
  rule: string;
  label: string;
  severity: "error" | "warn";
  message: string;
  details?: Record<string, unknown>;
}

export interface PageAuditReport {
  ok: boolean;
  checked: number;
  violations: PageAuditViolation[];
}

/** 统一 UI 不变量断言异常 */
export class UiInvariantError extends Error {
  readonly rule: string;
  readonly details?: Record<string, unknown>;

  constructor(message: string, rule = "ui-invariant", details?: Record<string, unknown>) {
    super(message);
    this.name = "UiInvariantError";
    this.rule = rule;
    this.details = details;
  }
}

function assertInvariant(
  condition: unknown,
  message: string,
  rule: string,
  details?: Record<string, unknown>
): asserts condition {
  if (!condition) {
    throw new UiInvariantError(message, rule, details);
  }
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
    throw new UiInvariantError(
      `[UI重叠] ${label}: overlap=${overlapW.toFixed(1)}x${overlapH.toFixed(1)}px ` +
        `A=${JSON.stringify(a)} B=${JSON.stringify(b)}`,
      "overlap",
      { a, b, overlapW, overlapH }
    );
  }
}

/** 校验一组兄弟控件彼此之间不发生布局重叠 */
export async function assertSiblingsNoOverlap(
  locators: LocatorLike,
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
  page: PageLike,
  locator: LocatorLike,
  label: string,
  tolerancePx = 2
): Promise<void> {
  const count = await locator.count();
  assertInvariant(count > 0, `${label} 未匹配到任何 DOM 元素`, "viewport", { label });

  const box = await locator.boundingBox();
  assertInvariant(box !== null, `${label} 必须具备有效渲染尺寸`, "viewport", { label });
  const vp = await page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight
  }));
  assertInvariant(
    box.x >= -tolerancePx,
    `${label} 左边界超出视口 (x=${box.x})`,
    "viewport",
    { box, vp }
  );
  assertInvariant(
    box.y >= -tolerancePx,
    `${label} 顶边界超出视口 (y=${box.y})`,
    "viewport",
    { box, vp }
  );
  assertInvariant(
    box.x + box.width <= vp.width + tolerancePx,
    `${label} 右边界溢出视口 (right=${box.x + box.width}, vp=${vp.width})`,
    "viewport",
    { box, vp }
  );
  assertInvariant(
    box.y + box.height <= vp.height + tolerancePx,
    `${label} 底边界溢出视口 (bottom=${box.y + box.height}, vp=${vp.height})`,
    "viewport",
    { box, vp }
  );
}

/** 校验页面或指定容器不存在意外水平滚动条溢出 */
export async function assertNoHorizontalOverflow(
  page: PageLike,
  label: string,
  tolerancePx = 2,
  container?: LocatorLike
): Promise<void> {
  const metrics = container
    ? await container.evaluate((el: HTMLElement) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth
      }))
    : await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth
      }));

  const diff = metrics.scrollWidth - metrics.clientWidth;
  assertInvariant(
    diff <= tolerancePx,
    `${label} 出现水平溢出 (scrollWidth=${metrics.scrollWidth}, clientWidth=${metrics.clientWidth})`,
    "horizontal-overflow",
    metrics
  );
}

/**
 * 校验页面不存在未翻译 i18n Key、未替换模板占位符或 [object Object]。
 * 自动跳过 <code>/<pre>/<kbd>/<samp>/<template> 及 display:none / visibility:hidden / hidden 隐藏节点。
 */
export async function assertNoRawI18nKeys(
  page: PageLike,
  label: string,
  options: RawI18nOptions = {}
): Promise<void> {
  const prefixGroup =
    options.prefixes && options.prefixes.length > 0
      ? options.prefixes.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
      : "";
  const customSource = options.customPattern?.source ?? "";
  const customFlags = options.customPattern
    ? options.customPattern.flags.includes("g")
      ? options.customPattern.flags
      : `${options.customPattern.flags}g`
    : "g";
  const ignoreDefs = (options.ignorePatterns ?? []).map((re) => ({
    source: re.source,
    flags: re.flags.replace(/g/g, "")
  }));
  const enableGeneric = Boolean(options.enableGenericPattern);
  const checkAttributes = options.checkAttributes !== false;

  const leaked = await page.evaluate(
    (payload: {
      prefixGroup: string;
      customSource: string;
      customFlags: string;
      ignoreDefs: Array<{ source: string; flags: string }>;
      ignoredTldSource: string;
      enableGeneric: boolean;
      checkAttributes: boolean;
    }) => {
      const {
        prefixGroup: pg,
        customSource: cs,
        customFlags: cf,
        ignoreDefs: ig,
        ignoredTldSource,
        enableGeneric: gen,
        checkAttributes: scanAttrs
      } = payload;
      const root = document.body;
      if (!root) return [];

      const ignoredTags = new Set([
        "SCRIPT",
        "STYLE",
        "NOSCRIPT",
        "TEMPLATE",
        "CODE",
        "PRE",
        "KBD",
        "SAMP"
      ]);
      const visCache = new WeakMap<Element, boolean>();
      const isElVisible = (nodeEl: Element | null): boolean => {
        if (!nodeEl) return true;
        const cached = visCache.get(nodeEl);
        if (cached !== undefined) return cached;
        let ok = true;
        if (ignoredTags.has(nodeEl.tagName)) {
          ok = false;
        } else if (nodeEl.hasAttribute && nodeEl.hasAttribute("hidden")) {
          ok = false;
        } else if (typeof getComputedStyle === "function") {
          const csStyle = getComputedStyle(nodeEl);
          if (
            csStyle.display === "none" ||
            csStyle.visibility === "hidden" ||
            csStyle.visibility === "collapse"
          ) {
            ok = false;
          }
        }
        if (ok && nodeEl.parentElement) {
          ok = isElVisible(nodeEl.parentElement);
        }
        visCache.set(nodeEl, ok);
        return ok;
      };

      const parts: string[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          return isElVisible(node.parentElement)
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_REJECT;
        }
      });
      let n: Node | null;
      while ((n = walker.nextNode())) {
        if (n.nodeValue) parts.push(n.nodeValue);
      }

      if (scanAttrs && typeof root.querySelectorAll === "function") {
        const attrNodes = root.querySelectorAll("[placeholder], [aria-label], [title]");
        for (let ai = 0; ai < attrNodes.length; ai += 1) {
          const attrEl = attrNodes[ai];
          if (!isElVisible(attrEl)) continue;
          for (const attrName of ["placeholder", "aria-label", "title"]) {
            const val = attrEl.getAttribute?.(attrName);
            if (val) parts.push(val);
          }
        }
      }
      const text = parts.join(" ");

      const hits = new Set<string>();
      const ignoreRes = ig.map((d) => new RegExp(d.source, d.flags));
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
          if (!tldRe.test(m) && !shouldIgnore(m)) hits.add(m);
        }
      } else if (gen) {
        const genericThreePart =
          /\b[a-z][a-zA-Z0-9_-]{1,20}\.[a-z][a-zA-Z0-9_-]{1,24}\.[a-z][a-zA-Z0-9_-]{1,32}\b/g;
        for (const m of text.match(genericThreePart) ?? []) {
          if (!tldRe.test(m) && !shouldIgnore(m)) hits.add(m);
        }
      }

      if (cs) {
        const customRe = new RegExp(cs, cf);
        for (const m of text.match(customRe) ?? []) {
          if (!shouldIgnore(m)) hits.add(m);
        }
      }
      return [...hits].slice(0, 12);
    },
    {
      prefixGroup,
      customSource,
      customFlags,
      ignoreDefs,
      ignoredTldSource: DEFAULT_IGNORED_TLD_RE.source,
      enableGeneric,
      checkAttributes
    }
  );

  assertInvariant(
    leaked.length === 0,
    `${label} 检测到裸露翻译键或未解析文本: ${leaked.join(", ")}`,
    "raw-i18n",
    { leaked }
  );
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
    throw new UiInvariantError(
      `[布局跳位] ${label}: dx=${dx.toFixed(1)}, dy=${dy.toFixed(1)}, dw=${dw.toFixed(1)}, dh=${dh.toFixed(1)} ` +
        `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
      "layout-shift",
      { dx, dy, dw, dh, before, after }
    );
  }
}

/** 保存全窗取证截图并返回绝对路径（供后续人工目视审图核查） */
export async function captureAuditScreenshot(
  page: PageLike,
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
 * 校验元素是否被高 z-index 浮层、祖先背景或兄弟遮罩物理遮挡（基于 elementsFromPoint 多点命中探测）。
 * 直接通过 locator.evaluate 执行，零句柄泄漏；中心点被挡或遮挡比例达标即判阻塞。
 */
export async function assertNotObscured(
  _page: PageLike,
  locator: LocatorLike,
  label: string,
  options: OcclusionAuditOptions = {}
): Promise<OcclusionResult> {
  const count = await locator.count();
  assertInvariant(count > 0, `${label} 未挂载或找不到 DOM 元素`, "occlusion", { label });
  const maxCoveredRatio = options.maxCoveredRatio ?? 0.4;

  const audit = await locator.evaluate((el: Element, threshold: number) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      return { obscured: true, centerBlocked: true, coveredRatio: 1, blockers: ["zero-size"] };
    }
    const padX = Math.min(4, r.width * 0.15);
    const padY = Math.min(4, r.height * 0.15);
    const pts: Array<[number, number]> = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + padX, r.top + padY],
      [r.right - padX, r.top + padY],
      [r.left + padX, r.bottom - padY],
      [r.right - padX, r.bottom - padY]
    ];

    const blockers = new Set<string>();
    let covered = 0;
    let centerBlocked = false;

    for (let idx = 0; idx < pts.length; idx += 1) {
      const [x, y] = pts[idx];
      if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) {
        covered += 1;
        if (idx === 0) centerBlocked = true;
        blockers.add("out-of-viewport");
        continue;
      }
      const rootNode = typeof el.getRootNode === "function" ? el.getRootNode() : null;
      const rootWithHit =
        rootNode && typeof (rootNode as unknown as { elementsFromPoint?: unknown }).elementsFromPoint === "function"
          ? (rootNode as unknown as { elementsFromPoint: (px: number, py: number) => Element[] })
          : document;
      const stack = rootWithHit.elementsFromPoint ? rootWithHit.elementsFromPoint(x, y) : [];
      if (stack.length > 0) {
        const top = stack[0];
        // 若命中点最顶层既不是自己也不是自身子元素（包含落入父级背景之后的情形），即属于被遮挡
        if (top !== el && !el.contains(top)) {
          covered += 1;
          if (idx === 0) centerBlocked = true;
          const idAttr = (top.getAttribute && top.getAttribute("data-testid")) || top.id;
          blockers.add(`${top.tagName.toLowerCase()}${idAttr ? `#${idAttr}` : ""}`);
          continue;
        }
      }

      // 若目标在 Shadow DOM 内，继续沿着 shadowHost 向上核验外层 document / 祖先 ShadowRoot 是否被全局遮罩盖住
      let curRoot: Node | null = rootNode as Node | null;
      let hostBlocked = false;
      for (let depth = 0; depth < 8 && curRoot && "host" in curRoot; depth += 1) {
        const hostEl = (curRoot as ShadowRoot).host;
        if (!hostEl) break;
        const outerRoot = typeof hostEl.getRootNode === "function" ? hostEl.getRootNode() : document;
        const outerHit =
          outerRoot &&
          typeof (outerRoot as unknown as { elementsFromPoint?: unknown }).elementsFromPoint === "function"
            ? (outerRoot as unknown as { elementsFromPoint: (px: number, py: number) => Element[] })
            : document;
        const outerStack = outerHit.elementsFromPoint ? outerHit.elementsFromPoint(x, y) : [];
        if (outerStack.length > 0) {
          const outerTop = outerStack[0];
          const sameOrChild =
            outerTop === hostEl || (typeof hostEl.contains === "function" && hostEl.contains(outerTop));
          if (!sameOrChild) {
            hostBlocked = true;
            const idAttr = (outerTop.getAttribute && outerTop.getAttribute("data-testid")) || outerTop.id;
            blockers.add(`shadow-host-blocked:${outerTop.tagName.toLowerCase()}${idAttr ? `#${idAttr}` : ""}`);
            break;
          }
        }
        curRoot = outerRoot as Node | null;
      }
      if (hostBlocked) {
        covered += 1;
        if (idx === 0) centerBlocked = true;
      }
    }

    const coveredRatio = covered / pts.length;
    return {
      obscured: centerBlocked || coveredRatio >= threshold,
      centerBlocked,
      coveredRatio,
      blockers: [...blockers]
    };
  }, maxCoveredRatio);

  assertInvariant(
    !audit.obscured,
    `[遮挡缺陷] ${label}: ${(audit.coveredRatio * 100).toFixed(0)}% 采样点被遮挡` +
      `${audit.centerBlocked ? "（含中心点击点）" : ""} (${audit.blockers.join(", ")})`,
    "occlusion",
    audit as unknown as Record<string, unknown>
  );

  return audit;
}

/**
 * 校验元素未被祖先 overflow / contain:paint 容器或 transform 包含块裁切。
 * 修复 CSS absolute/fixed 包含块跃迁、跨 iframe nodeType 判断、独立变换属性与可配视口裁剪开关。
 */
export async function assertNotClippedByOverflowAncestor(
  page: PageLike,
  locator: LocatorLike,
  label: string,
  minRatioOrOptions: number | ClipAuditOptions = 0.95
): Promise<ClipAuditResult> {
  const minVisibleRatio =
    typeof minRatioOrOptions === "number"
      ? minRatioOrOptions
      : (minRatioOrOptions.minVisibleRatio ?? 0.95);
  const checkOcclusion =
    typeof minRatioOrOptions === "object" ? Boolean(minRatioOrOptions.checkOcclusion) : false;
  const checkViewport =
    typeof minRatioOrOptions === "object" ? minRatioOrOptions.checkViewport !== false : true;

  const count = await locator.count();
  assertInvariant(count > 0, `${label} 未挂载或找不到 DOM 元素`, "clip", { label });

  const audit = await locator.evaluate((el: Element, shouldCheckViewport: boolean) => {
    if (!el || el.nodeType !== 1) {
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

    let left = shouldCheckViewport ? Math.max(0, r.left) : r.left;
    let top = shouldCheckViewport ? Math.max(0, r.top) : r.top;
    let right = shouldCheckViewport ? Math.min(window.innerWidth, r.right) : r.right;
    let bottom = shouldCheckViewport ? Math.min(window.innerHeight, r.bottom) : r.bottom;
    const clippedBy: string[] = [];

    if (
      shouldCheckViewport &&
      (left > r.left + 1 || top > r.top + 1 || right < r.right - 1 || bottom < r.bottom - 1)
    ) {
      clippedBy.push(`viewport(${window.innerWidth}x${window.innerHeight})`);
    }

    const isContainingBlockForFixed = (cs: CSSStyleDeclaration): boolean => {
      if (cs.transform && cs.transform !== "none") return true;
      if ((cs as unknown as Record<string, string>).translate && (cs as unknown as Record<string, string>).translate !== "none") return true;
      if ((cs as unknown as Record<string, string>).scale && (cs as unknown as Record<string, string>).scale !== "none") return true;
      if ((cs as unknown as Record<string, string>).rotate && (cs as unknown as Record<string, string>).rotate !== "none") return true;
      if (cs.perspective && cs.perspective !== "none") return true;
      if (cs.filter && cs.filter !== "none") return true;
      if (cs.backdropFilter && cs.backdropFilter !== "none") return true;
      if (cs.contain && /\b(layout|paint|strict|content)\b/.test(cs.contain)) return true;
      if ((cs as unknown as Record<string, string>).containerType && (cs as unknown as Record<string, string>).containerType !== "normal") return true;
      if (
        cs.willChange &&
        /\b(transform|translate|scale|rotate|perspective|filter|backdrop-filter)\b/.test(
          cs.willChange
        )
      ) {
        return true;
      }
      return false;
    };

    const getParentCrossShadow = (node: Element): Element | null => {
      if (node.parentElement) return node.parentElement;
      const root = node.getRootNode?.();
      if (root && "host" in root && (root as ShadowRoot).host) {
        return (root as ShadowRoot).host;
      }
      return null;
    };

    const selfPos = getComputedStyle(el).position;
    let skipUntilFixedCb = selfPos === "fixed";
    let skipStaticForAbsolute = selfPos === "absolute";
    let cur: Element | null = getParentCrossShadow(el);
    const rootDoc = el.ownerDocument?.documentElement || document.documentElement;

    while (cur && cur !== rootDoc) {
      const cs = getComputedStyle(cur);
      const isCbForFixed = isContainingBlockForFixed(cs);

      if (skipUntilFixedCb) {
        if (isCbForFixed) {
          skipUntilFixedCb = cs.position === "fixed";
          skipStaticForAbsolute = cs.position === "absolute";
        } else {
          cur = getParentCrossShadow(cur);
          continue;
        }
      } else if (skipStaticForAbsolute) {
        const isPosAncestor = cs.position !== "static" || isCbForFixed;
        if (!isPosAncestor) {
          cur = getParentCrossShadow(cur);
          continue;
        }
        skipStaticForAbsolute = cs.position === "absolute";
        if (cs.position === "fixed") skipUntilFixedCb = true;
      }

      const clipsContain = Boolean(cs.contain && /\b(paint|strict|content)\b/.test(cs.contain));
      const clipsX =
        clipsContain ||
        cs.overflowX === "hidden" ||
        cs.overflowX === "clip" ||
        cs.overflowX === "auto" ||
        cs.overflowX === "scroll";
      const clipsY =
        clipsContain ||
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
          const testId = cur.getAttribute && cur.getAttribute("data-testid");
          const tag = `${cur.tagName.toLowerCase()}${testId ? `[${testId}]` : ""}(${cs.overflowX}/${cs.overflowY}${clipsContain ? ",contain" : ""})`;
          clippedBy.push(tag);
        }
        left = nl;
        top = nt;
        right = nr;
        bottom = nb;
      }
      if (cs.position === "fixed") {
        skipUntilFixedCb = true;
      } else if (cs.position === "absolute") {
        skipStaticForAbsolute = true;
      }
      cur = getParentCrossShadow(cur);
    }

    const visW = Math.max(0, right - left);
    const visH = Math.max(0, bottom - top);
    return {
      visibleRatio: (visW * visH) / area,
      rect: { x: r.left, y: r.top, w: r.width, h: r.height },
      clippedRect: { x: left, y: top, w: visW, h: visH },
      clippedBy
    };
  }, checkViewport);

  assertInvariant(
    audit.visibleRatio >= minVisibleRatio,
    `[裁切缺陷] ${label}: 可见比例 ${(audit.visibleRatio * 100).toFixed(1)}% < ${(minVisibleRatio * 100).toFixed(1)}%，` +
      `裁切来源=${JSON.stringify(audit.clippedBy)}，rect=${JSON.stringify(audit.rect)}，clipped=${JSON.stringify(audit.clippedRect)}`,
    "clip",
    audit as unknown as Record<string, unknown>
  );

  if (checkOcclusion) {
    await assertNotObscured(page, locator, label);
  }

  return { visibleRatio: audit.visibleRatio, clippedBy: audit.clippedBy };
}

/**
 * 计算文本前景色与沿祖先层叠合成背景色之间的 WCAG 2.1 对比度。
 * 按真实 CSS stacking opacity 从内到外离屏合并（彻底消灭半透明禁用按钮造假绿与 opacity:0 假值 Bug）。
 */
export async function measureElementContrast(
  _page: PageLike,
  locator: LocatorLike
): Promise<ContrastResult> {
  const count = await locator.count();
  assertInvariant(count > 0, "measureElementContrast: 找不到目标元素", "contrast");

  return await locator.evaluate((el: Element) => {
    let canvasCtx: CanvasRenderingContext2D | null = null;
    try {
      const c = document.createElement("canvas");
      c.width = 1;
      c.height = 1;
      canvasCtx = c.getContext("2d", { willReadFrequently: true });
    } catch {
      canvasCtx = null;
    }

    const parseOpacity = (raw: string | undefined): number => {
      if (raw === undefined || raw === null || raw === "") return 1;
      const n = parseFloat(raw);
      return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
    };

    const parseCssColor = (color: string): [number, number, number, number] => {
      if (!color || color === "transparent") return [0, 0, 0, 0];
      const commaMatch =
        /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+%?))?\s*\)/i.exec(
          color
        );
      if (commaMatch) {
        const aRaw = commaMatch[4];
        const alpha =
          aRaw === undefined ? 1 : aRaw.endsWith("%") ? parseFloat(aRaw) / 100 : Number(aRaw);
        return [Number(commaMatch[1]), Number(commaMatch[2]), Number(commaMatch[3]), alpha];
      }
      const spaceMatch =
        /rgba?\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)/i.exec(color);
      if (spaceMatch) {
        const aRaw = spaceMatch[4];
        const alpha =
          aRaw === undefined ? 1 : aRaw.endsWith("%") ? parseFloat(aRaw) / 100 : Number(aRaw);
        return [Number(spaceMatch[1]), Number(spaceMatch[2]), Number(spaceMatch[3]), alpha];
      }
      if (canvasCtx) {
        canvasCtx.clearRect(0, 0, 1, 1);
        canvasCtx.fillStyle = "rgba(0,0,0,0)";
        canvasCtx.fillStyle = color;
        canvasCtx.fillRect(0, 0, 1, 1);
        const px = canvasCtx.getImageData(0, 0, 1, 1).data;
        return [px[0], px[1], px[2], px[3] / 255];
      }
      return [0, 0, 0, 0];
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
        return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    };

    const getParentCrossShadow = (node: Element): Element | null => {
      if (node.parentElement) return node.parentElement;
      const root = node.getRootNode?.();
      if (root && "host" in root && (root as ShadowRoot).host) {
        return (root as ShadowRoot).host;
      }
      return null;
    };

    const chain: Array<{ el: Element; cs: CSSStyleDeclaration }> = [];
    let cur: Element | null = el;
    let effectiveOpacity = 1;
    while (cur) {
      const curStyle = getComputedStyle(cur);
      effectiveOpacity *= parseOpacity(curStyle.opacity);
      chain.push({ el: cur, cs: curStyle });
      cur = getParentCrossShadow(cur);
    }

    // 准确模拟 CSS 离屏分层透明度合并：从自身 (i=0) 向外逐层复合背景并同步应用每一层的 opacity
    const hasNonNoneBgImage = (cs: CSSStyleDeclaration): boolean => {
      const bi = cs.backgroundImage;
      return Boolean(bi && bi !== "none" && bi.trim() !== "");
    };
    const selfStyle = chain[0].cs;
    const selfOp = parseOpacity(selfStyle.opacity);
    const selfBg = parseCssColor(selfStyle.backgroundColor);
    const selfFg = parseCssColor(selfStyle.color);
    let hasBackgroundImage = hasNonNoneBgImage(selfStyle);

    let bgLayer: [number, number, number, number] = [selfBg[0], selfBg[1], selfBg[2], selfBg[3] * selfOp];
    const selfFgOverBg = compositeOver(selfFg, selfBg);
    let fgLayer: [number, number, number, number] = [
      selfFgOverBg[0],
      selfFgOverBg[1],
      selfFgOverBg[2],
      selfFgOverBg[3] * selfOp
    ];

    for (let i = 1; i < chain.length; i += 1) {
      const ancStyle = chain[i].cs;
      if (bgLayer[3] < 0.99 && hasNonNoneBgImage(ancStyle)) {
        hasBackgroundImage = true;
      }
      const ancBg = parseCssColor(ancStyle.backgroundColor);
      const ancOp = parseOpacity(ancStyle.opacity);
      const mergedBg = compositeOver(bgLayer, ancBg);
      const mergedFg = compositeOver(fgLayer, ancBg);
      bgLayer = [mergedBg[0], mergedBg[1], mergedBg[2], mergedBg[3] * ancOp];
      fgLayer = [mergedFg[0], mergedFg[1], mergedFg[2], mergedFg[3] * ancOp];
    }

    const rootDoc = el.ownerDocument?.documentElement || document.documentElement;
    const rootStyle = getComputedStyle(rootDoc);
    const scheme = rootStyle.colorScheme || "";
    const prefersDark =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches;
    const isDarkBase = scheme.includes("dark") && (!scheme.includes("light") || prefersDark);
    const canvasBase: [number, number, number, number] = isDarkBase
      ? [18, 18, 18, 1]
      : [255, 255, 255, 1];

    const resolvedBg = compositeOver(bgLayer, canvasBase);
    const resolvedFg = compositeOver(fgLayer, canvasBase);

    const l1 = luminance(resolvedFg);
    const l2 = luminance(resolvedBg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const fontSizePx = parseFloat(selfStyle.fontSize) || 14;
    const fw = parseInt(selfStyle.fontWeight, 10) || 400;
    const isLargeText = fontSizePx >= 24 || (fontSizePx >= 18.66 && fw >= 700);
    const threshold = isLargeText ? 3.0 : 4.5;

    return {
      fg: `rgb(${Math.round(resolvedFg[0])}, ${Math.round(resolvedFg[1])}, ${Math.round(resolvedFg[2])})`,
      bg: `rgb(${Math.round(resolvedBg[0])}, ${Math.round(resolvedBg[1])}, ${Math.round(resolvedBg[2])})`,
      ratio: Number(ratio.toFixed(2)),
      fontSizePx,
      isLargeText,
      passAA: ratio >= threshold,
      effectiveOpacity: Number(effectiveOpacity.toFixed(3)),
      hasBackgroundImage
    };
  });
}

/** 断言元素满足 WCAG AA 对比度门禁 */
export async function assertElementContrastAA(
  page: PageLike,
  locator: LocatorLike,
  label: string
): Promise<ContrastResult> {
  const res = await measureElementContrast(page, locator);
  const required = res.isLargeText ? 3.0 : 4.5;
  const bgImageHint = res.hasBackgroundImage
    ? "（检测到 CSS background-image/渐变底，建议结合截图人工复核）"
    : "";
  assertInvariant(
    res.passAA,
    `[对比度不足] ${label}: ratio=${res.ratio}:1 < ${required}:1 (fg=${res.fg}, bg=${res.bg}, size=${res.fontSizePx}px, opacity=${res.effectiveOpacity})${bgImageHint}`,
    "contrast",
    res as unknown as Record<string, unknown>
  );
  return res;
}

/** 校验一组同级交互控件不存在宽度坍塌（<=2px）、被裁切（>=95%）或互相重叠 */
export async function assertNoHorizontalClipOrZeroWidth(
  page: PageLike,
  locators: LocatorLike,
  label: string,
  tolerancePx = 2
): Promise<void> {
  await assertSiblingsNoOverlap(locators, label, tolerancePx);
  const count = await locators.count();
  for (let i = 0; i < count; i += 1) {
    const item = locators.nth(i);
    if (!(await item.isVisible().catch(() => false))) continue;
    const box = await item.boundingBox();
    assertInvariant(box !== null, `${label} #${i} 缺少 boundingBox`, "zero-width");
    assertInvariant(
      box.width > 2,
      `${label} #${i} 宽度塌陷为 <= 2px (width=${box.width})`,
      "zero-width",
      { box }
    );
    await assertNotClippedByOverflowAncestor(page, item, `${label} #${i}`, 0.95);
  }
}

/** 挂载页面异常、Console Error、失败 HTTP 响应与断网 requestfailed 收集器 */
export function attachErrorCollectors(
  page: PageLike,
  options: ErrorCollectorOptions = {}
): PageErrorCollector {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const httpErrors: Array<{ url: string; status: number }> = [];
  const requestFailures: Array<{ url: string; reason: string }> = [];

  const trackHttp = options.trackHttpErrors !== false;
  const trackReqFail = options.trackRequestFailures !== false;
  const ignores = options.ignorePatterns ?? [];
  const isIgnored = (text: string): boolean => ignores.some((re) => re.test(text));

  const onPageError = (err: Error) => {
    const msg = err?.stack || err?.message || String(err);
    if (!isIgnored(msg)) pageErrors.push(msg);
  };
  const onConsole = (msg: ConsoleMessageLike) => {
    if (msg.type() !== "error") return;
    const txt = msg.text();
    if (!isIgnored(txt)) consoleErrors.push(txt);
  };
  const onResponse = (res: ResponseLike) => {
    if (!trackHttp) return;
    if (res.status() >= 400) {
      const url = res.url();
      if (!isIgnored(`${res.status()} ${url}`)) {
        httpErrors.push({ url, status: res.status() });
      }
    }
  };
  const onRequestFailed = (req: RequestLike) => {
    if (!trackReqFail) return;
    const url = req.url();
    const reason = req.failure()?.errorText || "requestfailed";
    if (!isIgnored(`${reason} ${url}`)) {
      requestFailures.push({ url, reason });
    }
  };

  page.on("pageerror", onPageError);
  page.on("console", onConsole);
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);

  return {
    pageErrors,
    consoleErrors,
    httpErrors,
    requestFailures,
    assertClean: (label = "page") => {
      assertInvariant(
        pageErrors.length === 0,
        `${label} 出现未捕获 pageerror: ${pageErrors.join(" | ")}`,
        "pageerror",
        { pageErrors }
      );
      assertInvariant(
        consoleErrors.length === 0,
        `${label} 出现 console.error: ${consoleErrors.join(" | ")}`,
        "console-error",
        { consoleErrors }
      );
      assertInvariant(
        httpErrors.length === 0,
        `${label} 出现 HTTP >= 400 响应: ${JSON.stringify(httpErrors)}`,
        "http-error",
        { httpErrors }
      );
      assertInvariant(
        requestFailures.length === 0,
        `${label} 出现网络请求失败 (requestfailed): ${JSON.stringify(requestFailures)}`,
        "request-failed",
        { requestFailures }
      );
    },
    dispose: () => {
      page.off("pageerror", onPageError);
      page.off("console", onConsole);
      page.off("response", onResponse);
      page.off("requestfailed", onRequestFailed);
    }
  };
}

/**
 * 软收集模式全页面 UI 审计引擎（不遇错即抛，一次扫描汇总所有违反不变量的缺陷列表）
 */
export async function auditPageUI(
  page: PageLike,
  options: PageAuditOptions = {}
): Promise<PageAuditReport> {
  const violations: PageAuditViolation[] = [];
  let checked = 0;
  const pageLabel = options.label || "page";

  const captureFailure = (rule: string, label: string, err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    const details = err instanceof UiInvariantError ? err.details : undefined;
    violations.push({ rule, label, severity: "error", message: msg, details });
  };

  checked += 1;
  try {
    await assertNoHorizontalOverflow(page, pageLabel);
  } catch (err) {
    captureFailure("horizontal-overflow", pageLabel, err);
  }

  for (const ov of options.overflowContainers ?? []) {
    checked += 1;
    try {
      await assertNoHorizontalOverflow(page, ov.label, ov.tolerancePx ?? 2, ov.locator);
    } catch (err) {
      captureFailure("horizontal-overflow", ov.label, err);
    }
  }

  for (const grp of options.siblingGroups ?? []) {
    checked += 1;
    try {
      await assertSiblingsNoOverlap(grp.locator, grp.label, grp.tolerancePx ?? 1);
    } catch (err) {
      captureFailure("overlap", grp.label, err);
    }
  }

  for (const target of options.targets ?? []) {
    if (target.checkViewport) {
      checked += 1;
      try {
        await assertWithinViewport(page, target.locator, target.label);
      } catch (err) {
        captureFailure("viewport", target.label, err);
      }
    }
    if (target.checkClip !== false) {
      checked += 1;
      try {
        await assertNotClippedByOverflowAncestor(
          page,
          target.locator,
          target.label,
          target.clipOptions ?? 0.95
        );
      } catch (err) {
        captureFailure("clip", target.label, err);
      }
    }
    if (target.checkOcclusion) {
      checked += 1;
      try {
        await assertNotObscured(page, target.locator, target.label);
      } catch (err) {
        captureFailure("occlusion", target.label, err);
      }
    }
    if (target.checkContrast) {
      checked += 1;
      try {
        await assertElementContrastAA(page, target.locator, target.label);
      } catch (err) {
        captureFailure("contrast", target.label, err);
      }
    }
  }

  if (options.checkI18n !== false) {
    checked += 1;
    try {
      await assertNoRawI18nKeys(page, pageLabel, options.i18nOptions);
    } catch (err) {
      captureFailure("raw-i18n", pageLabel, err);
    }
  }

  if (options.errorCollector) {
    checked += 1;
    try {
      options.errorCollector.assertClean(pageLabel);
    } catch (err) {
      captureFailure("runtime-error", pageLabel, err);
    }
  }

  return {
    ok: violations.length === 0,
    checked,
    violations
  };
}
