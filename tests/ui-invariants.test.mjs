// @covers resources/ui-invariants.ts
import { rmTempDirSync } from "./helpers/fs-cleanup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertBoundingBoxStable,
  assertElementContrastAA,
  assertNoHorizontalOverflow,
  assertNoOverlap,
  assertNoRawI18nKeys,
  assertNotClippedByOverflowAncestor,
  assertNotObscured,
  assertSiblingsNoOverlap,
  assertWithinViewport,
  attachErrorCollectors,
  auditPageUI,
  captureAuditScreenshot,
  measureElementContrast,
  resolveAuditScreenshotDir,
  UiInvariantError
} from "../resources/ui-invariants.ts";

function createEventMockPage(evalHandler) {
  const listeners = new Map();
  return {
    evaluate: async (fn, arg) => (evalHandler ? evalHandler(fn, arg) : fn(arg)),
    screenshot: async (opts) => {
      if (opts?.path) fs.writeFileSync(opts.path, "fake-png-bytes");
      return Buffer.from("fake");
    },
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    off: (ev, fn) => {
      listeners.get(ev)?.delete(fn);
    },
    emit: (ev, payload) => {
      for (const fn of listeners.get(ev) ?? []) fn(payload);
    },
    listenerCount: (ev) => (listeners.get(ev) ? listeners.get(ev).size : 0)
  };
}

function createMockLocator(box, extra = {}) {
  const list = extra.items || [{ box, text: extra.text ?? "", handle: extra.handle, visible: extra.visible ?? true }];
  const makeNodeLoc = (item) => ({
    count: async () => list.length,
    nth: (idx) => makeNodeLoc(list[idx]),
    isVisible: async () => item.visible !== false,
    boundingBox: async () => item.box,
    innerText: async () => item.text ?? "",
    evaluate: async (fn, arg) => (extra.eval ? extra.eval(fn, arg, item.handle) : fn(item.handle, arg))
  });
  return makeNodeLoc(list[0]);
}

test("assertNoOverlap、assertSiblingsNoOverlap 与 assertBoundingBoxStable 精准报错", async () => {
  assertNoOverlap({ x: 0, y: 0, width: 100, height: 40 }, { x: 110, y: 0, width: 100, height: 40 }, "并排按钮");
  assert.throws(
    () =>
      assertNoOverlap(
        { x: 0, y: 0, width: 100, height: 40 },
        { x: 80, y: 10, width: 100, height: 40 },
        "悬浮按钮压住输入框"
      ),
    (err) => err instanceof UiInvariantError && err.rule === "overlap"
  );

  const sibLoc = createMockLocator(null, {
    items: [
      { box: { x: 0, y: 0, width: 80, height: 30 }, text: "保存" },
      { box: { x: 60, y: 5, width: 80, height: 30 }, text: "取消" }
    ]
  });
  await assert.rejects(
    () => assertSiblingsNoOverlap(sibLoc, "工具栏按钮"),
    (err) => err instanceof UiInvariantError && err.rule === "overlap" && err.message.includes("保存")
  );

  assertBoundingBoxStable({ x: 10, y: 20, width: 200, height: 50 }, { x: 11, y: 21, width: 200, height: 50 }, 2, "输入框");
  assert.throws(
    () =>
      assertBoundingBoxStable(
        { x: 10, y: 20, width: 200, height: 50 },
        { x: 10, y: 40, width: 200, height: 50 },
        2,
        "输入框跳位"
      ),
    (err) => err instanceof UiInvariantError && err.rule === "layout-shift"
  );
});

test("attachErrorCollectors 全量捕获 pageerror/console/http/requestfailed 且 dispose 清理干净", () => {
  const page = createEventMockPage();
  const collector = attachErrorCollectors(page, {
    ignorePatterns: [/expected-ignore\.invalid/]
  });

  page.emit("pageerror", new Error("Uncaught boom"));
  page.emit("console", { type: () => "error", text: () => "React hydration failed" });
  page.emit("response", { status: () => 502, url: () => "https://api.example.invalid/bad" });
  page.emit("requestfailed", {
    url: () => "https://api.example.invalid/chat",
    failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" })
  });
  page.emit("requestfailed", {
    url: () => "https://expected-ignore.invalid/ping",
    failure: () => ({ errorText: "net::ERR_ABORTED" })
  });

  assert.equal(collector.pageErrors.length, 1);
  assert.equal(collector.consoleErrors.length, 1);
  assert.equal(collector.httpErrors.length, 1);
  assert.equal(collector.requestFailures.length, 1);

  assert.throws(() => collector.assertClean("首页"), UiInvariantError);

  collector.dispose();
  assert.equal(page.listenerCount("pageerror"), 0);
  assert.equal(page.listenerCount("console"), 0);
  assert.equal(page.listenerCount("response"), 0);
  assert.equal(page.listenerCount("requestfailed"), 0);
});

test("measureElementContrast 真实解析填充色，准确判定 disabled:opacity-50 假绿陷阱与 opacity:0", async () => {
  const origWindow = globalThis.window;
  const origDoc = globalThis.document;
  const origGetCs = globalThis.getComputedStyle;

  try {
    const docEl = { parentElement: null, getRootNode: () => null };
    const halfOpaqueBtn = { parentElement: docEl, getRootNode: () => null };
    const zeroOpacityParent = { parentElement: docEl, getRootNode: () => null };
    const invisibleText = { parentElement: zeroOpacityParent, getRootNode: () => null };

    const styleMap = new Map([
      [docEl, { backgroundColor: "rgb(255, 255, 255)", color: "rgb(0,0,0)", opacity: "1", colorScheme: "light" }],
      [
        halfOpaqueBtn,
        {
          backgroundColor: "rgb(0, 0, 0)",
          color: "oklch(1 0 0)", // 白色前景色交由 Canvas 解码
          opacity: "0.5",
          fontSize: "14px",
          fontWeight: "400"
        }
      ],
      [zeroOpacityParent, { backgroundColor: "rgb(0, 0, 0)", color: "rgb(0,0,0)", opacity: "0" }],
      [
        invisibleText,
        {
          backgroundColor: "transparent",
          color: "rgb(255, 255, 255)",
          opacity: "1",
          fontSize: "14px",
          fontWeight: "400"
        }
      ]
    ]);

    globalThis.getComputedStyle = (node) => styleMap.get(node) || { backgroundColor: "transparent", opacity: "1" };
    globalThis.window = { matchMedia: () => ({ matches: false }) };

    // Canvas mock 必须真正读取被赋值的 fillStyle 并按色值返回对应像素，拒绝写死常量
    const colorTable = {
      "oklch(1 0 0)": [255, 255, 255, 255],
      "rgba(0,0,0,0)": [0, 0, 0, 0]
    };
    globalThis.document = {
      documentElement: docEl,
      createElement: () => ({
        width: 1,
        height: 1,
        getContext: () => ({
          _fill: "rgba(0,0,0,0)",
          clearRect() {},
          set fillStyle(v) {
            this._fill = v;
          },
          fillRect() {},
          getImageData() {
            return { data: new Uint8ClampedArray(colorTable[this._fill] || [0, 0, 0, 0]) };
          }
        })
      })
    };

    const page = createEventMockPage();

    // 1. disabled:opacity-50 黑底白字在白底上真实对比度 ~3.95:1 (FAIL AA)
    const btnLoc = createMockLocator({ x: 0, y: 0, width: 100, height: 32 }, { handle: halfOpaqueBtn });
    const btnRes = await measureElementContrast(page, btnLoc);
    assert.equal(btnRes.bg, "rgb(128, 128, 128)");
    assert.equal(btnRes.fg, "rgb(255, 255, 255)");
    assert.equal(btnRes.ratio < 4.5, true);
    assert.equal(btnRes.passAA, false);

    // 2. opacity: 0 祖先不可触发 0 || 1 假值 Bug，应完全透明透出白底（1:1 FAIL）
    const invLoc = createMockLocator({ x: 0, y: 0, width: 100, height: 20 }, { handle: invisibleText });
    const invRes = await measureElementContrast(page, invLoc);
    assert.equal(invRes.bg, "rgb(255, 255, 255)");
    assert.equal(invRes.ratio, 1);
    await assert.rejects(() => assertElementContrastAA(page, invLoc, "全透明按钮"), UiInvariantError);
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDoc;
    globalThis.getComputedStyle = origGetCs;
  }
});

test("assertNotObscured 准确检出祖先遮挡与中心 40% 遮挡；裁切探针支持 absolute/ShadowDOM/contain:paint/长页", async () => {
  const origWindow = globalThis.window;
  const origDoc = globalThis.document;
  const origGetCs = globalThis.getComputedStyle;

  try {
    class FakeEl {
      constructor(tag, rect, style, parent = null) {
        this.nodeType = 1;
        this.tagName = tag.toUpperCase();
        this._rect = rect;
        this._style = style;
        this.parentElement = parent;
        this._root = null;
      }
      getBoundingClientRect() {
        return this._rect;
      }
      getRootNode() {
        return this._root;
      }
      getAttribute() {
        return null;
      }
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      }
    }

    const docEl = new FakeEl("html", { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }, { position: "static" });
    const relWrap = new FakeEl("div", { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }, { position: "relative" }, docEl);
    const staticCard = new FakeEl("div", { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 }, { position: "static", overflowX: "hidden", overflowY: "hidden" }, relWrap);
    const absMenu = new FakeEl("div", { left: 20, top: 20, right: 140, bottom: 100, width: 120, height: 80 }, { position: "absolute" }, staticCard);

    // Shadow DOM 测试 + 长页面底部元素 (y=900 > innerHeight=600)
    const hostWrap = new FakeEl("my-card", { left: 0, top: 850, right: 400, bottom: 1050, width: 400, height: 200 }, { position: "relative", contain: "paint" }, docEl);
    const shadowBtn = new FakeEl("button", { left: 20, top: 900, right: 120, bottom: 940, width: 100, height: 40 }, { position: "relative" }, null);
    shadowBtn._root = { host: hostWrap };

    // 场景 A：祖先节点排在 elementsFromPoint 最前（模拟 z-index: -1 掉到父容器背后）
    let hitMode = "ancestor-behind";
    const smallBadge = new FakeEl("span", { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 }, {}, relWrap);
    smallBadge.id = "badge";
    const outerModal = new FakeEl("div", { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }, { position: "fixed" }, docEl);
    outerModal.id = "global-modal";

    const shadowInViewHost = new FakeEl("my-card", { left: 0, top: 0, right: 400, bottom: 200, width: 400, height: 200 }, { position: "relative" }, docEl);
    const shadowInViewBtn = new FakeEl("button", { left: 20, top: 20, right: 120, bottom: 60, width: 100, height: 40 }, { position: "relative" }, null);

    globalThis.getComputedStyle = (el) => el._style || {};
    globalThis.window = { innerWidth: 800, innerHeight: 600 };
    globalThis.document = {
      documentElement: docEl,
      elementsFromPoint: (x, y) => {
        if (hitMode === "shadow-clear") return [shadowInViewHost, docEl];
        if (hitMode === "shadow-outer-modal") return [outerModal, shadowInViewHost, docEl];
        if (hitMode === "ancestor-behind") return [staticCard, absMenu];
        if (hitMode === "center-only") {
          // 中心点 (80, 60) 被 smallBadge 遮住，其余四角未被挡
          return Math.abs(x - 80) < 2 && Math.abs(y - 60) < 2 ? [smallBadge, absMenu] : [absMenu];
        }
        return [absMenu];
      }
    };

    const page = createEventMockPage();
    const menuLoc = createMockLocator({ x: 20, y: 20, width: 120, height: 80 }, { handle: absMenu });

    // 1. absolute 跳过 static 容器，完全可见
    const clipRes = await assertNotClippedByOverflowAncestor(page, menuLoc, "下拉菜单", 0.95);
    assert.equal(clipRes.visibleRatio, 1);

    // 2. Shadow DOM + 长页面下方元素：关闭视口检查后应在 contain:paint 内部完好可见；且视口内 Shadow DOM 需同时通过内层与外层 host 核验
    let shadowRootHitCount = 0;
    shadowInViewHost._root = docEl;
    shadowInViewBtn._root = {
      host: shadowInViewHost,
      elementsFromPoint: () => {
        shadowRootHitCount += 1;
        return [shadowInViewBtn];
      }
    };
    const shadowLoc = createMockLocator({ x: 20, y: 900, width: 100, height: 40 }, { handle: shadowBtn });
    const shadowClip = await assertNotClippedByOverflowAncestor(page, shadowLoc, "折叠线下按钮", {
      minVisibleRatio: 0.95,
      checkViewport: false
    });
    assert.equal(shadowClip.visibleRatio, 1);

    hitMode = "shadow-clear";
    const shadowViewLoc = createMockLocator({ x: 20, y: 20, width: 100, height: 40 }, { handle: shadowInViewBtn });
    const shadowOcc = await assertNotObscured(page, shadowViewLoc, "Shadow内按钮");
    assert.equal(shadowOcc.obscured, false);
    assert.equal(shadowRootHitCount > 0, true);

    // 2.5 外层全局 modal 遮住 shadowHost 时必须报遮挡
    hitMode = "shadow-outer-modal";
    await assert.rejects(
      () => assertNotObscured(page, shadowViewLoc, "外层被Modal盖住的Shadow按钮"),
      (err) =>
        err instanceof UiInvariantError &&
        err.rule === "occlusion" &&
        err.message.includes("shadow-host-blocked")
    );

    // 3. 祖先遮挡必须报错
    hitMode = "ancestor-behind";
    await assert.rejects(
      () => assertNotObscured(page, menuLoc, "掉入父背景的菜单"),
      (err) => err instanceof UiInvariantError && err.rule === "occlusion"
    );

    // 4. 仅正中心点被遮挡（20%），同样必须拦截
    hitMode = "center-only";
    await assert.rejects(
      () => assertNotObscured(page, menuLoc, "中心被角标挡住的按钮"),
      (err) => err instanceof UiInvariantError && err.rule === "occlusion" && err.message.includes("中心点击点")
    );
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDoc;
    globalThis.getComputedStyle = origGetCs;
  }
});

test("assertNoRawI18nKeys 真正运行 TreeWalker 过滤 <code> 与 display:none 隐藏节点", async () => {
  const origDoc = globalThis.document;
  const origNf = globalThis.NodeFilter;
  const origGetCs = globalThis.getComputedStyle;

  try {
    globalThis.NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 };

    const codeParent = { tagName: "CODE", parentElement: null, hasAttribute: () => false };
    const hiddenParent = { tagName: "SPAN", parentElement: null, hasAttribute: () => false };
    const visibleSpan = { tagName: "SPAN", parentElement: null, hasAttribute: () => false };

    globalThis.getComputedStyle = (el) => {
      if (el === hiddenParent) return { display: "none", visibility: "visible" };
      return { display: "block", visibility: "visible" };
    };

    const allTextNodes = [
      { nodeValue: "settings.code.example", parentElement: codeParent },
      { nodeValue: "settings.hidden.secret", parentElement: hiddenParent },
      { nodeValue: "app.json", parentElement: visibleSpan },
      { nodeValue: "正常已翻译按钮", parentElement: visibleSpan }
    ];

    // 真实模拟浏览器 TreeWalker 调用传入的 filter.acceptNode！
    const createRealWalker = (nodes) => ({
      _i: 0,
      _nodes: nodes,
      _filter: null,
      nextNode() {
        while (this._i < this._nodes.length) {
          const cand = this._nodes[this._i++];
          if (!this._filter || this._filter.acceptNode(cand) === 1) {
            return cand;
          }
        }
        return null;
      }
    });

    globalThis.document = {
      body: {},
      createTreeWalker: (_root, _show, filter) => {
        const w = createRealWalker(allTextNodes);
        w._filter = filter;
        return w;
      }
    };

    const page = createEventMockPage();
    // 即使传入 prefixes: ["settings", "app"]，因为前两者在 <code> 和 display:none 中且 app.json 在忽略后缀名单内，必须安全放行！
    await assertNoRawI18nKeys(page, "设置页", { prefixes: ["settings", "app"] });

    // 验证 customPattern 保留 i 标志（不丢正则修饰符）
    allTextNodes.push({ nodeValue: "TODO_CASE_INSENSITIVE", parentElement: visibleSpan });
    await assert.rejects(
      () => assertNoRawI18nKeys(page, "设置页", { customPattern: /todo_case_insensitive/i }),
      (err) => err instanceof UiInvariantError && err.message.includes("TODO_CASE_INSENSITIVE")
    );
    allTextNodes.pop();

    // 把一条裸 key 放到可见 SPAN 里，必须精准拦截！
    allTextNodes.push({ nodeValue: "settings.tabs.title", parentElement: visibleSpan });
    await assert.rejects(
      () => assertNoRawI18nKeys(page, "设置页", { prefixes: ["settings"] }),
      (err) => err instanceof UiInvariantError && err.message.includes("settings.tabs.title")
    );
  } finally {
    globalThis.document = origDoc;
    globalThis.NodeFilter = origNf;
    globalThis.getComputedStyle = origGetCs;
  }
});

test("auditPageUI 软收集多类违规并一次全量返回，截图目录隔离", async () => {
  const tmpShotDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-shots-"));
  try {
    const outShot = await captureAuditScreenshot(createEventMockPage(), "modal-check", tmpShotDir);
    assert.equal(fs.existsSync(outShot), true);
    assert.equal(resolveAuditScreenshotDir().includes("test-catalog-audit-screenshots"), true);

    const page = createEventMockPage((fn) => {
      const src = fn.toString();
      if (src.includes("scrollWidth")) return { scrollWidth: 1200, clientWidth: 800 };
      if (src.includes("innerWidth")) return { width: 800, height: 600 };
      return [];
    });

    const collector = attachErrorCollectors(page);
    page.emit("requestfailed", {
      url: () => "https://api.example.invalid/v1/save",
      failure: () => ({ errorText: "net::ERR_FAILED" })
    });

    const outOfViewportLoc = createMockLocator({ x: 750, y: 10, width: 120, height: 40 });
    const report = await auditPageUI(page, {
      label: "审计测试页",
      checkI18n: false,
      errorCollector: collector,
      targets: [
        {
          locator: outOfViewportLoc,
          label: "右侧弹出窗",
          checkViewport: true,
          checkClip: false
        }
      ]
    });

    assert.equal(report.ok, false);
    assert.deepEqual(
      report.violations.map((v) => v.rule),
      ["horizontal-overflow", "viewport", "runtime-error"]
    );
  } finally {
    rmTempDirSync(tmpShotDir);
  }
});

test("v3.1 UI 探针增强：placeholder/aria-label 属性 i18n 检测与可见性缓存、gradient 背景提示", async () => {
  const origDoc = globalThis.document;
  const origNf = globalThis.NodeFilter;
  const origGetCs = globalThis.getComputedStyle;
  const origWin = globalThis.window;

  try {
    // 1. 属性 i18n 扫描（placeholder/aria-label/title）+ 隐藏控件忽略 + WeakMap 减少重复 getComputedStyle + checkAttributes:false 关闭
    globalThis.NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 };
    let csCalls = 0;
    const sharedSection = { tagName: "SECTION", parentElement: null, hasAttribute: () => false };
    const visInput = {
      tagName: "INPUT",
      parentElement: sharedSection,
      hasAttribute: () => false,
      getAttribute: (k) => (k === "placeholder" ? "settings.input.placeholder" : null)
    };
    const visBtn = {
      tagName: "BUTTON",
      parentElement: sharedSection,
      hasAttribute: () => false,
      getAttribute: (k) => (k === "aria-label" ? "common.actions.save" : null)
    };
    const hiddenInput = {
      tagName: "INPUT",
      parentElement: sharedSection,
      hasAttribute: (k) => k === "hidden",
      getAttribute: (k) => (k === "placeholder" ? "settings.hidden.key" : null)
    };

    globalThis.getComputedStyle = () => {
      csCalls += 1;
      return { display: "block", visibility: "visible" };
    };
    globalThis.document = {
      body: {
        querySelectorAll: () => [visInput, visBtn, hiddenInput]
      },
      createTreeWalker: (_root, _show, filter) => {
        const nodes = [{ nodeValue: "正常正文", parentElement: visBtn }];
        let i = 0;
        return {
          nextNode() {
            while (i < nodes.length) {
              const cand = nodes[i++];
              if (filter.acceptNode(cand) === 1) return cand;
            }
            return null;
          }
        };
      }
    };

    const page = createEventMockPage();
    await assert.rejects(
      () => assertNoRawI18nKeys(page, "表单属性页", { prefixes: ["settings", "common"] }),
      (err) =>
        err instanceof UiInvariantError &&
        err.message.includes("settings.input.placeholder") &&
        err.message.includes("common.actions.save") &&
        !err.message.includes("settings.hidden.key")
    );
    // sharedSection 仅需计算 1 次（被 visBtn/visInput 多次复用缓存命中）
    assert.equal(csCalls <= 4, true, `getComputedStyle 应命中 WeakMap 缓存，实际调用 ${csCalls}`);

    // checkAttributes: false 时忽略属性上的 key
    await assertNoRawI18nKeys(page, "表单关闭属性检测", {
      prefixes: ["settings", "common"],
      checkAttributes: false
    });

    // 2. gradient backgroundImage 检测 + 失败附带人工复核提示
    const gradCard = {
      tagName: "DIV",
      parentElement: null,
      _cs: {
        color: "rgb(255, 255, 255)",
        backgroundColor: "rgba(0, 0, 0, 0)",
        backgroundImage: "linear-gradient(90deg, #eee, #fff)",
        opacity: "1",
        fontSize: "14px",
        fontWeight: "400"
      }
    };
    globalThis.getComputedStyle = (el) => el._cs || { colorScheme: "light", color: "rgb(0,0,0)", backgroundColor: "rgb(255,255,255)", opacity: "1" };
    globalThis.window = { matchMedia: () => ({ matches: false }) };
    globalThis.document = { documentElement: { tagName: "HTML", _cs: { colorScheme: "light" } } };

    const gradLoc = createMockLocator({ x: 0, y: 0, width: 100, height: 30 }, { handle: gradCard });
    const gradRes = await measureElementContrast(page, gradLoc);
    assert.equal(gradRes.hasBackgroundImage, true);
    assert.equal(gradRes.passAA, false);

    await assert.rejects(
      () => assertElementContrastAA(page, gradLoc, "渐变徽章"),
      (err) => err instanceof UiInvariantError && err.message.includes("background-image")
    );
  } finally {
    globalThis.document = origDoc;
    globalThis.NodeFilter = origNf;
    globalThis.getComputedStyle = origGetCs;
    globalThis.window = origWin;
  }
});
