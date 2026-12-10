// @covers scripts/lib/code-lexer.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  detectLanguageFamily,
  extractTestBlocks,
  findMatchingDelimiter,
  maskCommentsAndStrings
} from "../scripts/lib/code-lexer.mjs";

test("detectLanguageFamily 精确识别主流工程语言及其词法族别", () => {
  assert.deepEqual(detectLanguageFamily("src/app.tsx"), { language: "ts", family: "c-like" });
  assert.deepEqual(detectLanguageFamily("tests/auth_test.py"), {
    language: "python",
    family: "hash-lang"
  });
  assert.deepEqual(detectLanguageFamily("pkg/pay_test.go"), { language: "go", family: "c-like" });
  assert.deepEqual(detectLanguageFamily("tests/lib.rs"), { language: "rust", family: "c-like" });
  assert.deepEqual(detectLanguageFamily("spec/user_spec.rb"), {
    language: "ruby",
    family: "hash-lang"
  });
  assert.deepEqual(detectLanguageFamily("tests/OrderTest.php"), { language: "php", family: "c-like" });
});

test("maskCommentsAndStrings 严格保持长度与换行对齐并正确处理嵌套模板与正则字面量", () => {
  const jsSource = [
    'const msg = "expect(true).toBe(true) // fake";',
    "const re = /a\"b\\/c/gi;",
    "const tpl = `hello ${a > b ? `ok ${c === 1}` : 'no'} world`;",
    "// test('ghost', () => {});",
    "const x = a / b / 2;"
  ].join("\n");

  const masked = maskCommentsAndStrings(jsSource, "js");
  assert.equal(masked.length, jsSource.length);
  assert.equal(masked.split("\n").length, jsSource.split("\n").length);

  // 字符串内的假测试文本被清空
  assert.equal(masked.includes("expect(true)"), false);
  assert.equal(masked.includes("ghost"), false);
  // 正则字面量内部引号未破坏后续模板字符串解析，模板插值内真实表达式得以保留
  assert.equal(masked.includes("a > b"), true);
  assert.equal(masked.includes("c === 1"), true);
  assert.equal(masked.includes("a / b / 2"), true);
});

test("maskCommentsAndStrings 正确处理 Python 三引号、Go raw string 与 Rust 生命周期", () => {
  const pySrc = [
    'doc = """',
    "def test_fake():",
    "    assert True",
    '"""',
    "def test_real():",
    "    assert 1 + 1 == 2  # comment 'unclosed"
  ].join("\n");
  const pyMasked = maskCommentsAndStrings(pySrc, "python");
  assert.equal(pyMasked.length, pySrc.length);
  assert.equal(pyMasked.includes("test_fake"), false);
  assert.equal(pyMasked.includes("def test_real():"), true);

  const rsSrc = [
    "fn borrow<'a>(s: &'a str) -> &'a str {",
    '    let raw = r#"fake === "quote" not ended"#;',
    "    let ch = '\\'';",
    "    if s.len() > 0 { s } else { raw }",
    "}"
  ].join("\n");
  const rsMasked = maskCommentsAndStrings(rsSrc, "rust");
  assert.equal(rsMasked.length, rsSrc.length);
  assert.equal(rsMasked.includes("fake ==="), false);
  // 生命周期 'a 绝对不能开启字符串状态把后面全部屏蔽
  assert.equal(rsMasked.includes("s.len() > 0"), true);

  const goSrc = 'const raw = `expect(1).toBe(1) // "`;\nvar ok = a == b';
  const goMasked = maskCommentsAndStrings(goSrc, "go");
  assert.equal(goMasked.length, goSrc.length);
  assert.equal(goMasked.includes("expect(1)"), false);
  assert.equal(goMasked.includes("a == b"), true);
});

test("extractTestBlocks 跨语言精准提取叶子用例边界与跳过标识", () => {
  const jsCode = [
    'describe("suite", () => {',
    '  test("normal", () => {',
    "    assert.equal(1 + 2, 3);",
    "  });",
    '  it.skip("skipped one", () => {});',
    '  it.todo("pending feature");',
    "});"
  ].join("\n");
  const jsBlocks = extractTestBlocks(jsCode, maskCommentsAndStrings(jsCode, "js"), "js");
  assert.equal(jsBlocks.length, 3);
  assert.equal(jsBlocks[0].name, "normal");
  assert.equal(jsBlocks[0].skipped, false);
  assert.equal(jsBlocks[1].skipped, true);
  assert.equal(jsBlocks[2].skipped, true);

  const pyCode = [
    "@pytest.mark.skip(reason='wip')",
    "def test_skip_me():",
    "    pass",
    "",
    "def test_active():",
    "    assert compute(2) == 4"
  ].join("\n");
  const pyBlocks = extractTestBlocks(pyCode, maskCommentsAndStrings(pyCode, "python"), "python");
  assert.equal(pyBlocks.length, 2);
  assert.equal(pyBlocks[0].name, "test_skip_me");
  assert.equal(pyBlocks[0].skipped, true);
  assert.equal(pyBlocks[1].name, "test_active");
  assert.equal(pyBlocks[1].skipped, false);
});

test("v3.0 盲审回归：正则 /=\"/、TSX 英文撇号、Node {skip:true}、f-string、Ruby 后置 if、Java/C# 多注解含{}、Dart 与 Swift", () => {
  // 1. JS 正则字面量 /="/ 不得触发引号吞没整文件
  const eqReSrc = 'const r = /="/;\nconst a = 4;\ntest("after", () => { assert.equal(a, 4); });';
  const eqMasked = maskCommentsAndStrings(eqReSrc, "js");
  assert.equal(eqMasked.includes("const a = 4"), true);

  // 2. TSX 文本中的英文撇号 Don't 不吞后续断言
  const tsxSrc = [
    'test("renders warning", () => {',
    "  render(<p>Don't panic</p>);",
    "  expect(screen.getByText(/panic/)).toBeInTheDocument();",
    "});"
  ].join("\n");
  const tsxMasked = maskCommentsAndStrings(tsxSrc, "ts", { jsx: true });
  assert.equal(tsxMasked.includes("toBeInTheDocument"), true);

  // 3. Node { skip: true } 与 { skip: "why" }
  const nodeSkipSrc = [
    'test("opt skip bool", { skip: true }, () => { assert.equal(1, 2); });',
    'test("opt skip str", { skip: "broken" }, () => { assert.equal(1, 2); });'
  ].join("\n");
  const nodeBlocks = extractTestBlocks(nodeSkipSrc, maskCommentsAndStrings(nodeSkipSrc, "js"), "js");
  assert.equal(nodeBlocks.length, 2);
  assert.equal(nodeBlocks[0].skipped, true);
  assert.equal(nodeBlocks[1].skipped, true);

  // 4. Python 3.12+ f-string 嵌套同款双引号 & Kotlin 原始三引号 \dir\
  const fStrSrc = 'def test_f():\n    x = f"a={d["b"]}"\n    assert len(x) > 0\n';
  const fMasked = maskCommentsAndStrings(fStrSrc, "python");
  assert.equal(fMasked.includes("assert len(x) > 0"), true);

  const ktSrc = '@Test\nfun testPath() {\n  val p = """C:\\dir\\"""\n  assertEquals("ok", p)\n}';
  const ktMasked = maskCommentsAndStrings(ktSrc, "kotlin");
  assert.equal(ktMasked.includes("assertEquals"), true);

  // 5. C# 多特性含数组花括号 [InlineData(new int[] { 1, 2 })] 完整提取方法体
  const csSrc = [
    "[Theory]",
    "[InlineData(new int[] { 1, 2 })]",
    "public void TestSum(int[] arr) {",
    "    Assert.Equal(3, arr[0] + arr[1]);",
    "}"
  ].join("\n");
  const csBlocks = extractTestBlocks(csSrc, maskCommentsAndStrings(csSrc, "csharp"), "csharp");
  assert.equal(csBlocks.length, 1);
  assert.equal(csBlocks[0].name, "TestSum");
  assert.equal(csBlocks[0].maskedBody.includes("Assert.Equal"), true);

  // 6. Ruby 字符字面量 ?"、#{插值}、后置 if 与花括号 it 块
  const rbSrc = [
    'it "first" do',
    "  q = ?\"",
    "  return if ready?",
    '  msg = "hi #{a == "b"}"',
    "  expect(q).to eq('x')",
    "end",
    'it "second" { expect(2).to eq(2) }'
  ].join("\n");
  const rbBlocks = extractTestBlocks(rbSrc, maskCommentsAndStrings(rbSrc, "ruby"), "ruby");
  assert.equal(rbBlocks.length, 2);
  assert.equal(rbBlocks[0].name, "first");
  assert.equal(rbBlocks[1].name, "second");

  // 7. Dart 与 Swift 测试块提取
  const dartSrc = 'testWidgets("btn", (t) async { expect(1, 1); });\ntest("s", () {}, skip: true);';
  const dartBlocks = extractTestBlocks(dartSrc, maskCommentsAndStrings(dartSrc, "dart"), "dart");
  assert.equal(dartBlocks.length, 2);
  assert.equal(dartBlocks[1].skipped, true);

  const swiftSrc = "@Test func calcWorks() { #expect(1 == 1) }\nfunc testLegacy() { XCTAssertEqual(2, 2) }";
  const swiftBlocks = extractTestBlocks(swiftSrc, maskCommentsAndStrings(swiftSrc, "swift"), "swift");
  assert.equal(swiftBlocks.length, 2);
});

test("v3.0 二轮盲审回归：TSX 闭合防误判、describe.skip、Python 多行签名、表达式体及 Zig 块提取", () => {
  // 1. TSX </button> 除法防误触发正则字面量 & 单引号 '<div>' 正常闭合
  const tsxSrc = [
    'test("tsx tag", () => {',
    "  const a = 1 / 2;",
    "  render(<button>Don't panic</button>);",
    "  const html = '<div>';",
    "  expect(html.length + a).toBeGreaterThan(0);",
    "});"
  ].join("\n");
  const tsxMasked = maskCommentsAndStrings(tsxSrc, "ts", { jsx: true });
  const tsxBlocks = extractTestBlocks(tsxSrc, tsxMasked, "ts");
  assert.equal(tsxBlocks.length, 1);
  assert.equal(tsxMasked.includes("toBeGreaterThan"), true);

  // 2. describe.skip / { todo: true } / t.skip() 套件跳过语义
  const skipSuiteSrc = [
    'describe.skip("pending suite", () => {',
    '  it("inner case", () => { expect(1).toBe(1); });',
    "});",
    'test("todo opt", { todo: true }, () => { assert.equal(1, 2); });',
    'test("ctx skip", (t) => { t.skip("wip"); });'
  ].join("\n");
  const skipBlocks = extractTestBlocks(
    skipSuiteSrc,
    maskCommentsAndStrings(skipSuiteSrc, "js"),
    "js"
  );
  assert.equal(skipBlocks.length, 3);
  assert.equal(skipBlocks.every((b) => b.skipped === true), true);

  // 3. Python Black 多行参数签名 & 长多行装饰器
  const pySrc = [
    "@pytest.mark.parametrize(",
    '    "a,b",',
    "    [",
    "        (1, 2),",
    "        (3, 4),",
    "        (5, 6),",
    "        (7, 8),",
    "    ],",
    ")",
    "def test_black_multiline(",
    "    first_arg: int,",
    "    second_arg: str,",
    ") -> None:",
    "    assert first_arg > 0 and len(second_arg) >= 0",
    ""
  ].join("\n");
  const pyBlocks = extractTestBlocks(pySrc, maskCommentsAndStrings(pySrc, "python"), "python");
  assert.equal(pyBlocks.length, 1);
  assert.equal(pyBlocks[0].name, "test_black_multiline");
  assert.equal(pyBlocks[0].maskedBody.includes("assert first_arg"), true);

  // 4. Kotlin `= expr` 与 C# `=> expr;` 单行表达式测试体
  const ktExpr = "@Test\nfun exprWorks() = assertEquals(4, 2 + 2)\n";
  const ktExprBlocks = extractTestBlocks(ktExpr, maskCommentsAndStrings(ktExpr, "kotlin"), "kotlin");
  assert.equal(ktExprBlocks.length, 1);
  assert.equal(ktExprBlocks[0].maskedBody.includes("assertEquals"), true);

  const csExpr = "[Fact]\npublic void ExprFact() => Assert.True(1 < 2);\n";
  const csExprBlocks = extractTestBlocks(csExpr, maskCommentsAndStrings(csExpr, "csharp"), "csharp");
  assert.equal(csExprBlocks.length, 1);
  assert.equal(csExprBlocks[0].maskedBody.includes("Assert.True"), true);

  // 5. 自定义扩展（Zig test "name" {}）块抽取
  const zigSrc = 'test "add numbers" { try std.testing.expectEqual(3, 1 + 2); }\n';
  const zigBlocks = extractTestBlocks(zigSrc, maskCommentsAndStrings(zigSrc, "zig"), "zig");
  assert.equal(zigBlocks.length, 1);
  assert.equal(zigBlocks[0].name, "add numbers");
});

test("v3.0 三轮盲审回归：TSX 标签/x++/if正则、findMatchingDelimiter=-1、Ruby 三元/while、Dart 三引号、Python BOM/fstring 与类级 Disabled", () => {
  // 1. <div>/api</div>、x++ / 2 与 if (cond) /a"b/.test(s)
  const jsxEdge = [
    'test("edges", () => {',
    "  const el = <div>/api</div>;",
    "  let x = 10; const y = x++ / 2;",
    '  if (y > 0) /a"b/.test(s);',
    "  expect(el).toBeDefined();",
    "});"
  ].join("\n");
  const jsxMasked = maskCommentsAndStrings(jsxEdge, "ts", { jsx: true });
  assert.equal(jsxMasked.includes("/api</div>"), true);
  assert.equal(jsxMasked.includes("test(s)"), true);
  assert.equal(jsxMasked.includes('a"b'), false);

  // 2. findMatchingDelimiter 未闭合返回 -1
  assert.equal(findMatchingDelimiter("foo(a, (b)", 3, "(", ")"), -1);

  // 3. Python f-string 内单行引号换行容错 + BOM 首行缩进 + pytest.skip()
  const pyEdge = "\uFEFFdef test_first():\n    x = f\"a={'unclosed\n    assert 1 == 1\ndef test_sk():\n    pytest.skip('wip')\n";
  const pyBlocks = extractTestBlocks(pyEdge, maskCommentsAndStrings(pyEdge, "python"), "python");
  assert.equal(pyBlocks.length, 2);
  assert.equal(pyBlocks[0].maskedBody.includes("assert 1 == 1"), true);
  assert.equal(pyBlocks[1].skipped, true);

  // 4. Ruby 三元 ?'a':'b'、match /a"b/、while ... end 与单行 do ... end
  const rbEdge = [
    'it "ruby edges" do',
    "  v = cond ?'a':'b'",
    '  ok = msg.match /a"b/',
    "  while ok; break; end",
    "  items.each do |i| puts i end",
    "  assert_equal 'a', v",
    "end"
  ].join("\n");
  const rbMasked = maskCommentsAndStrings(rbEdge, "ruby");
  const rbBlocks = extractTestBlocks(rbEdge, rbMasked, "ruby");
  assert.equal(rbBlocks.length, 1);
  assert.equal(rbBlocks[0].maskedBody.includes("assert_equal"), true);

  // 5. Dart / Swift 三引号保护
  const dartTriple = 'test("tri", () { final s = \'\'\'a\n"catch (e) {}"\'\'\'; expect(s.length, 1); });';
  const dartMasked = maskCommentsAndStrings(dartTriple, "dart");
  assert.equal(dartMasked.includes("catch"), false);
  assert.equal(dartMasked.includes("expect(s.length, 1)"), true);

  // 6. Java 类级 @Disabled 必须标记所有测试方法为 skipped
  const javaDisabled = [
    "@Disabled",
    "class SuiteDisabledTest {",
    "  @Test void first() { assertEquals(1, 2); }",
    "  @Test void second() { assertEquals(2, 3); }",
    "}"
  ].join("\n");
  const jBlocks = extractTestBlocks(javaDisabled, maskCommentsAndStrings(javaDisabled, "java"), "java");
  assert.equal(jBlocks.length, 2);
  assert.equal(jBlocks.every((b) => b.skipped === true), true);
});

test("v3.0 四轮盲审回归：Python 顶格三引号闭合不截断函数、无分号行首正则与注释 @Disabled 不误判跳过", () => {
  // 1. Python 函数内部顶格闭合 """ 与 '''（含 CRLF）不截断后续 assert，函数外模块 docstring 不并入
  for (const nl of ["\n", "\r\n"]) {
    const pyFlushTriple = [
      "def test_flush_triple_quotes():",
      '    doc_a = """line1',
      "line2",
      '"""',
      "    doc_b = '''single1",
      "single2",
      "'''",
      "    assert doc_a != doc_b",
      "",
      '"""',
      "def test_inside_module_doc(): pass",
      '"""'
    ].join(nl);
    const blocks = extractTestBlocks(pyFlushTriple, maskCommentsAndStrings(pyFlushTriple, "python"), "python");
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].maskedBody.includes("assert"), true);
    assert.equal(blocks[0].rawBody.includes("test_inside_module_doc"), false);
  }

  // 2. 无分号风格换行后独立行首正则与多行除法区分
  const noSemiSrc = [
    'test("no_semi_regex", () => {',
    "  const s = readInput()",
    '  /a"b/.test(s)',
    "  const ratio = total",
    "    / count",
    "  expect(ratio).toBe(1)",
    "})"
  ].join("\n");
  const noSemiMasked = maskCommentsAndStrings(noSemiSrc, "js");
  assert.equal(noSemiMasked.includes('a"b'), false);
  assert.equal(noSemiMasked.includes("/ count"), true);
  assert.equal(noSemiMasked.includes("expect(ratio).toBe(1)"), true);

  // 3. 注释提及 @Disabled / #[ignore] / @pytest.mark.skip 不误判后续测试为 skipped
  const javaNote = "// previously @Disabled for flaky network\n@Test\nvoid activeJavaTest() { assertEquals(1, 1); }\n";
  const javaNoteBlocks = extractTestBlocks(javaNote, maskCommentsAndStrings(javaNote, "java"), "java");
  assert.equal(javaNoteBlocks.length, 1);
  assert.equal(javaNoteBlocks[0].skipped, false);

  const rustNote = "// previously #[ignore]\n#[test]\nfn active_rust_test() { assert_eq!(1, 1); }\n";
  const rustNoteBlocks = extractTestBlocks(rustNote, maskCommentsAndStrings(rustNote, "rust"), "rust");
  assert.equal(rustNoteBlocks.length, 1);
  assert.equal(rustNoteBlocks[0].skipped, false);

  const pyNote = "# previously @pytest.mark.skip\ndef test_active_py():\n    assert 1 == 1\n";
  const pyNoteBlocks = extractTestBlocks(pyNote, maskCommentsAndStrings(pyNote, "python"), "python");
  assert.equal(pyNoteBlocks.length, 1);
  assert.equal(pyNoteBlocks[0].skipped, false);
});

test("v3.0 五轮盲审回归：Rust/Kotlin 跨块隔断、Kotlin 反引号函数名、=> 正则与 C++14 数字分隔符", () => {
  // 1. Rust 短 #[ignore] / #[should_panic] 测试绝不跨 } 污染下一测试
  const rustSrc = [
    "#[test] #[ignore] fn t1() { assert_eq!(1, 2); }",
    "#[test] fn t2() { assert_eq!(2, 3); }",
    '#[test] #[should_panic] fn p1() { panic!("boom"); }',
    "#[test] fn p2_empty() { let _ = 1; }"
  ].join("\n");
  const rustBlocks = extractTestBlocks(rustSrc, maskCommentsAndStrings(rustSrc, "rust"), "rust");
  assert.equal(rustBlocks.length, 4);
  assert.equal(rustBlocks[0].skipped, true);
  assert.equal(rustBlocks[1].skipped, false);
  assert.equal(rustBlocks[2].attrMetaRaw.includes("should_panic"), true);
  assert.equal(rustBlocks[3].attrMetaRaw.includes("should_panic"), false);

  // 2. Kotlin 无分号单表达式 @Disabled 不跨块污染后续测试，且反引号名（含英文撇号）完整提取
  const ktSrc = [
    "@Disabled @Test fun skipExpr() = assertEquals(1, 2)",
    "@Test fun `should calculate total discount`() { assertEquals(3, 1 + 2) }",
    "@Test fun `user's balance`() = assertEquals(2, 1 + 1)"
  ].join("\n");
  const ktBlocks = extractTestBlocks(ktSrc, maskCommentsAndStrings(ktSrc, "kotlin"), "kotlin");
  assert.equal(ktBlocks.length, 3);
  assert.equal(ktBlocks[0].skipped, true);
  assert.equal(ktBlocks[1].skipped, false);
  assert.equal(ktBlocks[1].name, "should calculate total discount");
  assert.equal(ktBlocks[2].skipped, false);
  assert.equal(ktBlocks[2].name, "user's balance");

  // 3. JS/TS 箭头函数 => 后紧接 /a"b/.test(s) 正则字面量不误开字符串
  const arrowSrc = 'test("arrow regex", () => { const fn = (s) => /a"b/.test(s) && expect(s).toBe("ok"); });\n';
  const arrowMasked = maskCommentsAndStrings(arrowSrc, "ts");
  assert.equal(arrowMasked.includes('a"b'), false);
  assert.equal(arrowMasked.includes('expect(s).toBe(" " )') || arrowMasked.includes("expect(s).toBe("), true);

  // 4. C++14 单引号数字分隔符 1'000 / 0xFF'FF / 0b1010'0001 不吞同行后续断言与闭合括号
  for (const cppSrc of [
    "TEST(Math, SingleLineSep) { long x = 1'000; long h = 0xFF'FF; long b = 0b1010'0001; ASSERT_EQ(x + h + b, 66696); }\n",
    "TEST(Math, MultiLineSep) {\n  long x = 1'000'000;\n  ASSERT_EQ(x, 1000000);\n}\n"
  ]) {
    const cppMasked = maskCommentsAndStrings(cppSrc, "cpp");
    const cppBlocks = extractTestBlocks(cppSrc, cppMasked, "cpp");
    assert.equal(cppBlocks.length, 1);
    assert.equal(cppBlocks[0].maskedBody.includes("ASSERT_EQ"), true);
  }
});

test("v3.0 六轮盲审回归：Kotlin 换行单表达式与 C-like 插值字符串内嵌不配对花括号隔离", () => {
  // 1. Kotlin 换行单表达式 & 链式换行不截断
  const ktWrap = [
    "@Test",
    "fun multiLineExpr() =",
    "    assertEquals(4, 2 + 2)",
    "@Test",
    "fun chainExpr() = compute()",
    "    .also { assertEquals(4, it) }"
  ].join("\n");
  const ktWrapBlocks = extractTestBlocks(ktWrap, maskCommentsAndStrings(ktWrap, "kotlin"), "kotlin");
  assert.equal(ktWrapBlocks.length, 2);
  assert.equal(ktWrapBlocks[0].maskedBody.includes("assertEquals"), true);
  assert.equal(ktWrapBlocks[1].maskedBody.includes("also"), true);

  // 2. Kotlin / Dart / C# / Swift 字符串插值内部字面量包含未配对 `{` 不得吞掉函数闭合或相邻用例
  const ktInterp = [
    "@Test fun firstTest() {",
    '    val s = "payload=${"{"}"',
    "    assertEquals(1, s.length)",
    "}",
    "@Test fun secondTest() {",
    "    assertEquals(2, 1 + 1)",
    "}"
  ].join("\n");
  const ktInterpBlocks = extractTestBlocks(ktInterp, maskCommentsAndStrings(ktInterp, "kotlin"), "kotlin");
  assert.equal(ktInterpBlocks.length, 2);
  assert.equal(ktInterpBlocks[0].maskedBody.includes("assertEquals"), true);

  const dartInterp = [
    'test("dart_first", () {',
    '  final s = "payload=${"{"}";',
    "  expect(s.length, 1);",
    "});",
    'test("dart_second", () { expect(1, 1); });'
  ].join("\n");
  const dartInterpBlocks = extractTestBlocks(dartInterp, maskCommentsAndStrings(dartInterp, "dart"), "dart");
  assert.equal(dartInterpBlocks.length, 2);
  assert.equal(dartInterpBlocks[0].maskedBody.includes("expect(s.length, 1)"), true);

  const csInterp = [
    "[Fact] public void FirstFact() {",
    '  var s = $"payload={Get("{")}";',
    "  Assert.Equal(1, s.Length);",
    "}",
    "[Fact] public void SecondFact() { Assert.True(1 < 2); }"
  ].join("\n");
  const csInterpBlocks = extractTestBlocks(csInterp, maskCommentsAndStrings(csInterp, "csharp"), "csharp");
  assert.equal(csInterpBlocks.length, 2);
  assert.equal(csInterpBlocks[0].maskedBody.includes("Assert.Equal"), true);

  const swiftInterp = [
    '@Test func firstSwift() {',
    '  let s = "payload=\\("{")"',
    "  #expect(s.count == 1)",
    "}",
    "@Test func secondSwift() { #expect(1 == 1) }"
  ].join("\n");
  const swiftInterpBlocks = extractTestBlocks(swiftInterp, maskCommentsAndStrings(swiftInterp, "swift"), "swift");
  assert.equal(swiftInterpBlocks.length, 2);
  assert.equal(swiftInterpBlocks[0].maskedBody.includes("#expect(s.count == 1)"), true);
});

test("v3.0 七轮盲审回归：Dart 单引号插值/raw 串、C# @$\"\"/$@\"\"、Ruby .end/while do、TSX URL 与 PHP 8 #[Test]", () => {
  // 1. Dart 单引号插值 `'val=${map['k']}'` 与跨行 `${ ... }` 及 `r'a\'` 原始串
  const dartSrc = [
    "test('dart_sq_interp', () {",
    "  final s = 'val=${map['k']}';",
    "  final r = r'a\\';",
    "  expect(s.isNotEmpty && r.isNotEmpty, true);",
    "});",
    "test('dart_second', () { expect(1, 1); });"
  ].join("\n");
  const dartBlocks = extractTestBlocks(dartSrc, maskCommentsAndStrings(dartSrc, "dart"), "dart");
  assert.equal(dartBlocks.length, 2);
  assert.equal(dartBlocks[0].maskedBody.includes("expect(s.isNotEmpty"), true);

  // 2. C# `@$"..."` 与 `$@"..."` 复合逐字插值不吞引号并隔绝内嵌花括号
  const csVerbatim = [
    "[Fact] public void FirstVer() {",
    '  var p1 = @$"C:\\dir\\{Get("{")}',
    'line2";',
    '  var p2 = $@"D:\\{Get("x")}";',
    "  Assert.NotNull(p1);",
    "}",
    "[Fact] public void SecondVer() { Assert.True(1 < 2); }"
  ].join("\n");
  const csVerBlocks = extractTestBlocks(csVerbatim, maskCommentsAndStrings(csVerbatim, "csharp"), "csharp");
  assert.equal(csVerBlocks.length, 2);
  assert.equal(csVerBlocks[0].maskedBody.includes("Assert.NotNull"), true);

  // 3. Ruby `.end` 属性调用不误减 depth，且 `while cond do ... end` 不重复计数
  const rbLoops = [
    'it "handles dot end and while do" do',
    "  r = (1..5).end",
    "  while r > 10 do",
    "    break",
    "  end",
    "  expect(r).to eq(5)",
    "end",
    'it "next rb case" do',
    "  expect(2).to eq(2)",
    "end"
  ].join("\n");
  const rbLoopBlocks = extractTestBlocks(rbLoops, maskCommentsAndStrings(rbLoops, "ruby"), "ruby");
  assert.equal(rbLoopBlocks.length, 2);
  assert.equal(rbLoopBlocks[0].maskedBody.includes("expect(r).to eq(5)"), true);

  // 4. TSX 裸 URL `https://` 放行不吞后续 JSX 关闭与测试括号
  const tsxUrl = 'test("url", () => { render(<span>See https://example.com</span>); expect(1).toBe(1); });\n';
  const tsxUrlMasked = maskCommentsAndStrings(tsxUrl, "ts", { jsx: true });
  assert.equal(tsxUrlMasked.includes("expect(1).toBe(1)"), true);

  // 5. PHP 8 `#[Test]` 保留 `CODE` 并抽取测试方法，且过滤普通 helper
  const phpSrc = [
    "<?php",
    "function helperNotTest() { return 1; }",
    "#[Test]",
    "public function verifiesAttr() { $this->assertSame(1, 1); }"
  ].join("\n");
  const phpMasked = maskCommentsAndStrings(phpSrc, "php");
  assert.equal(phpMasked.includes("#[Test]"), true);
  const phpBlocks = extractTestBlocks(phpSrc, phpMasked, "php");
  assert.equal(phpBlocks.length, 1);
  assert.equal(phpBlocks[0].name, "verifiesAttr");
});

test("v3.0 八轮盲审回归：AVA serial/Vitest 修饰符（for/skipIf/runIf/fails/sequential）与 TS 非空断言除法不误启正则", () => {
  // 1. AVA test.serial / test.serial.skip 与 Vitest fails / sequential / for / skipIf / runIf
  const jsModsSrc = [
    'test.serial("ava serial", (t) => { t.is(1, 1); });',
    'test.serial.skip("ava serial skip", (t) => { t.is(1, 2); });',
    'test.fails("vitest fails", () => { expect(1).toBe(2); });',
    'test.sequential("vitest seq", () => { expect(2).toBe(2); });',
    'test.for([1, 2])("vitest for %i", (n) => { expect(n).toBeGreaterThan(0); });',
    'test.skipIf(isWin)("vitest conditional skip", () => { expect(true).toBe(true); });',
    'test.runIf(isLinux)("vitest runIf", () => { expect(3).toBe(3); });'
  ].join("\n");
  const jsModsBlocks = extractTestBlocks(jsModsSrc, maskCommentsAndStrings(jsModsSrc, "ts"), "ts");
  assert.equal(jsModsBlocks.length, 7);
  assert.equal(jsModsBlocks[0].skipped, false);
  assert.equal(jsModsBlocks[1].skipped, true);
  assert.equal(jsModsBlocks[4].name, "vitest for %i");
  assert.equal(jsModsBlocks[4].maskedBody.includes("toBeGreaterThan"), true);
  assert.equal(jsModsBlocks[5].name, "vitest conditional skip");
  assert.equal(jsModsBlocks[5].skipped, false);
  assert.equal(jsModsBlocks[6].name, "vitest runIf");

  // 2. TypeScript 非空断言除法 `a! / 2; b! / 2;` 不得误启正则字面量，同时前置 `!/re/` 与 `!= /re/` 仍正常识别正则
  const tsBangDiv = [
    'test("ts bang division", () => {',
    "  const a = x! / 2; const hiddenFlag = 1; const b = y! / 2;",
    '  const re1 = !/a"b/.test(s);',
    '  const re2 = s != /c"d/.exec(s);',
    "  expect(a + hiddenFlag + b).toBeGreaterThan(0);",
    "  expect(re1 && re2).toBe(true);",
    "});"
  ].join("\n");
  const tsBangMasked = maskCommentsAndStrings(tsBangDiv, "ts");
  assert.equal(tsBangMasked.includes("const hiddenFlag = 1;"), true);
  assert.equal(tsBangMasked.includes('a"b'), false);
  assert.equal(tsBangMasked.includes('c"d'), false);
});

test("v3.1 词法与块抽取：Rust 代理对字符字面量、test.each 模板、Python 混合缩进、嵌套测试与 ?. 跳过守卫", () => {
  // 1. Rust 非 BMP emoji 字符字面量 `'🚀'`（UTF-16 length=2）与生字符字面量不影响后续代码掩码
  const rustSrc = [
    "#[test]",
    "fn emoji_char_test() {",
    "    let ch = '🚀';",
    '    let msg = "secret \\"quote\\"";',
    "    assert_ne!(ch, 'x');",
    "}"
  ].join("\n");
  const rustMasked = maskCommentsAndStrings(rustSrc, "rust");
  assert.equal(rustMasked.includes("assert_ne!"), true);
  assert.equal(rustMasked.includes("secret"), false);
  const rustBlocks = extractTestBlocks(rustSrc, rustMasked, "rust");
  assert.equal(rustBlocks.length, 1);
  assert.equal(rustBlocks[0].name, "emoji_char_test");

  // 2. Tagged template `test.each` 表格驱动测试
  const eachSrc = [
    "test.each`",
    "  a | b",
    "  1 | 1",
    '`("table %i", ({ a, b }) => {',
    "  expect(a).toBe(b);",
    "});"
  ].join("\n");
  const eachBlocks = extractTestBlocks(eachSrc, maskCommentsAndStrings(eachSrc, "js"), "js");
  assert.equal(eachBlocks.length, 1);
  assert.equal(eachBlocks[0].maskedBody.includes("toBe"), true);

  // 3. Python Tab+Space 混合缩进对齐（tabstop=4）与条件 skip
  const pyTabSrc = [
    "def test_mixed_indent():",
    "\tif not has_gpu:",
    "        pytest.skip('need gpu')",
    "\tassert compute() == 42",
    "",
    "def test_unconditional_skip():",
    "\tpytest.skip('wip')",
    "    assert True"
  ].join("\n");
  const pyTabBlocks = extractTestBlocks(pyTabSrc, maskCommentsAndStrings(pyTabSrc, "python"), "python");
  assert.equal(pyTabBlocks.length, 2);
  assert.equal(pyTabBlocks[0].skipped, false);
  assert.equal(pyTabBlocks[0].maskedBody.includes("compute()"), true);
  assert.equal(pyTabBlocks[1].skipped, true);

  // 4. 嵌套 test/t.test 捕获 childRelativeSpans；可选链 `?.` 不误判为三元条件跳过
  const nestedSrc = [
    'test("outer", async (t) => {',
    '  await t.test("inner", () => {',
    "    assert.ok(true);",
    "  });",
    "});",
    'test("optional chain then skip", (t) => {',
    "  const v = cfg?.flag;",
    '  t.skip("unconditional after ?.");',
    "});"
  ].join("\n");
  const nestedBlocks = extractTestBlocks(nestedSrc, maskCommentsAndStrings(nestedSrc, "js"), "js");
  const outer = nestedBlocks.find((b) => b.name === "outer");
  assert.ok(outer);
  assert.equal(Array.isArray(outer.childRelativeSpans), true);
  assert.equal(outer.childRelativeSpans.length, 1);
  const optChainSkip = nestedBlocks.find((b) => b.name === "optional chain then skip");
  assert.ok(optChainSkip);
  assert.equal(optChainSkip.skipped, true);
});
