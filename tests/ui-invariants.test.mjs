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
  assertWithinViewport,
  attachErrorCollectors,
  auditPageUI,
  captureAuditScreenshot,
  measureElementContrast,
  resolveAuditScreenshotDir,
  UiInvariantError
} from "../resources/ui-invariants.ts";

/** 构建带事件发布与截图桩的轻量 PageLike Mock */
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
  return {
    count: async () => 1,
    nth: () => createMockLocator(box, extra),
    isVisible: async () => true,
    boundingBox: async () => box,
    innerText: async () => extra.text ?? "",
    elementHandle: async () => extra.handle ?? { fakeHandle: true },
    evaluate: async (fn, arg) => (extra.eval ? extra.eval(fn, arg) : fn(extra.handle, arg))
  };
}

test("assertNoOverlap 与 assertBoundingBoxStable 正确检出违规并抛出 UiInvariantError", () => {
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

test("attachErrorCollectors 捕获 requestfailed 且 dispose 完整释放监听 (D-10)", () => {
  const page = createEventMockPage();
  const collector = attachErrorCollectors(page, {
    ignorePatterns: [/expected-ignore\.invalid/]
  });

  page.emit("requestfailed", {
    url: () => "https://api.example.invalid/chat",
    failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" })
  });
  // 命中的忽略规则不计数
  page.emit("requestfailed", {
    url: () => "https://expected-ignore.invalid/ping",
    failure: () => ({ errorText: "net::ERR_ABORTED" })
  });

  assert.equal(collector.requestFailures.length, 1);
  assert.throws(
    () => collector.assertClean("首页"),
    (err) => err instanceof UiInvariantError && err.rule === "request-failed"
  );

  collector.dispose();
  assert.equal(page.listenerCount("pageerror"), 0);
  assert.equal(page.listenerCount("console"), 0);
  assert.equal(page.listenerCount("response"), 0);
  assert.equal(page.listenerCount("requestfailed"), 0);
});

test("measureElementContrast 支持现代 CSS 颜色 Canvas 解码与祖先 opacity 累乘 (D-06)", async () => {
  const origWindow = globalThis.window;
  const origDoc = globalThis.document;
  const origGetCs = globalThis.getComputedStyle;

  try {
    const parentEl = {
      parentElement: null,
      getRootNode: () => null
    };
    const textEl = {
      parentElement: parentEl,
      getRootNode: () => null
    };

    const styleMap = new Map([
      [
        parentEl,
        {
          backgroundColor: "rgb(255, 255, 255)",
          color: "rgb(0, 0, 0)",
          opacity: "1",
          colorScheme: "light"
        }
      ],
      [
        textEl,
        {
          backgroundColor: "transparent",
          color: "oklch(0.2 0 0)", // 深灰文本，但叠加父级或自身低 opacity 后应降低对比度
          opacity: "0.25",
          fontSize: "14px",
          fontWeight: "400"
        }
      ]
    ]);

    globalThis.getComputedStyle = (node) => styleMap.get(node) || { backgroundColor: "transparent", opacity: "1" };
    globalThis.window = { matchMedia: () => ({ matches: false }) };
    globalThis.document = {
      documentElement: parentEl,
      createElement: () => ({
        width: 1,
        height: 1,
        getContext: () => ({
          _fill: "",
          clearRect() {},
          set fillStyle(v) {
            this._fill = v;
          },
          fillRect() {},
          getImageData: () => ({ data: new Uint8ClampedArray([25, 25, 25, 255]) })
        })
      })
    };

    const page = createEventMockPage();
    const loc = createMockLocator({ x: 10, y: 10, width: 100, height: 20 }, { handle: textEl });
    const res = await measureElementContrast(page, loc);

    assert.equal(res.effectiveOpacity, 0.25);
    assert.equal(res.passAA, false);
    await assert.rejects(
      () => assertElementContrastAA(page, loc, "低透明度灰字"),
      (err) => err instanceof UiInvariantError && err.rule === "contrast"
    );
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDoc;
    globalThis.getComputedStyle = origGetCs;
  }
});

test("assertNotClippedByOverflowAncestor 遵守 absolute 跳过 static 祖先，assertNotObscured 捕获遮罩 (D-09)", async () => {
  const origWindow = globalThis.window;
  const origDoc = globalThis.document;
  const origGetCs = globalThis.getComputedStyle;
  const origHtmlEl = globalThis.HTMLElement;
  const origSvgEl = globalThis.SVGElement;

  try {
    class FakeHTMLElement {
      constructor(tag, rect, style, parent = null) {
        this.tagName = tag.toUpperCase();
        this._rect = rect;
        this._style = style;
        this.parentElement = parent;
      }
      getBoundingClientRect() {
        return this._rect;
      }
      getRootNode() {
        return null;
      }
      getAttribute() {
        return null;
      }
      contains(other) {
        return other === this;
      }
    }
    class FakeSVGElement {}

    globalThis.HTMLElement = FakeHTMLElement;
    globalThis.SVGElement = FakeSVGElement;

    // 外层 relative 容器宽 800x600；中间 static 卡片只有 100x30 且 overflow: hidden；内层 absolute 菜单 120x80 不应被中间 static 裁切！
    const rootDocEl = new FakeHTMLElement("html", { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }, { position: "static" });
    const relWrap = new FakeHTMLElement("div", { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }, { position: "relative", overflowX: "visible", overflowY: "visible" }, rootDocEl);
    const staticCard = new FakeHTMLElement("div", { left: 10, top: 10, right: 110, bottom: 40, width: 100, height: 30 }, { position: "static", overflowX: "hidden", overflowY: "hidden" }, relWrap);
    const absMenu = new FakeHTMLElement("div", { left: 20, top: 20, right: 140, bottom: 100, width: 120, height: 80 }, { position: "absolute" }, staticCard);
    const overlayMask = new FakeHTMLElement("div", { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 }, { position: "fixed" }, rootDocEl);
    overlayMask.id = "loading-backdrop";

    globalThis.getComputedStyle = (el) => el._style || {};
    globalThis.window = { innerWidth: 800, innerHeight: 600 };
    globalThis.document = {
      documentElement: rootDocEl,
      elementsFromPoint: () => [overlayMask, absMenu]
    };

    const page = createEventMockPage();
    const menuLoc = createMockLocator({ x: 20, y: 20, width: 120, height: 80 }, { handle: absMenu });

    // 1. 绝不因中间 static + overflow-hidden 误报裁切
    const clipRes = await assertNotClippedByOverflowAncestor(page, menuLoc, "下拉菜单", 0.95);
    assert.equal(clipRes.visibleRatio, 1);

    // 2. elementsFromPoint 命中全屏遮罩，必须抛出遮挡缺陷
    await assert.rejects(
      () => assertNotObscured(page, menuLoc, "下拉菜单"),
      (err) => err instanceof UiInvariantError && err.rule === "occlusion" && err.message.includes("loading-backdrop")
    );
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDoc;
    globalThis.getComputedStyle = origGetCs;
    globalThis.HTMLElement = origHtmlEl;
    globalThis.SVGElement = origSvgEl;
  }
});

test("auditPageUI 软收集多类违规并一次全量返回，不遇错即抛；截图目录走隔离路径", async () => {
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
    assert.equal(report.violations.length, 3);
    assert.deepEqual(
      report.violations.map((v) => v.rule),
      ["horizontal-overflow", "viewport", "runtime-error"]
    );
  } finally {
    fs.rmSync(tmpShotDir, { recursive: true, force: true });
  }
});

test("assertNoRawI18nKeys 默认忽略 <code>/<pre> 代码示例且不误杀常规文本", async () => {
  const origDoc = globalThis.document;
  const origNf = globalThis.NodeFilter;
  try {
    globalThis.NodeFilter = { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 };
    const textNodes = [
      { nodeValue: "console.log.bind", parentElement: { tagName: "CODE", parentElement: null } },
      { nodeValue: "settings.tabs.title", parentElement: { tagName: "SPAN", parentElement: null } }
    ];
    let idx = 0;
    globalThis.document = {
      body: {},
      createTreeWalker: () => ({
        nextNode: () => (idx < textNodes.length ? textNodes[idx++] : null)
      })
    };

    const page = createEventMockPage();
    // 未指定 prefixes 时，<code> 里的三段字符串不触发报错
    await assertNoRawI18nKeys(page, "文档页");

    // 复位 walker 并传 prefixes: ["settings"]，精确捕获 SPAN 里的 settings.tabs.title
    idx = 0;
    await assert.rejects(
      () => assertNoRawI18nKeys(page, "设置页", { prefixes: ["settings"] }),
      (err) => err instanceof UiInvariantError && err.message.includes("settings.tabs.title")
    );
  } finally {
    globalThis.document = origDoc;
    globalThis.NodeFilter = origNf;
  }
});
