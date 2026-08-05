// [Import-Enhance] 导入内容弹窗增强回归测试
// 验证：1) tags 输入框存在 2) AI checkbox 存在且默认禁用 3) 提交逻辑传 tags 4) AI 分析开关逻辑
// 运行方式：node tests/regression/test-import-enhancements.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');

let passed = 0, failed = 0;
function check(name, condition, detail = '') {
  if (condition) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; console.log(`  FAIL  ${name}  ${detail}`); }
}

console.log('='.repeat(60));
console.log('导入内容弹窗增强回归测试');
console.log('='.repeat(60));

// === 1. tags 输入框存在 ===
console.log('\n--- 1. tags 输入框存在 ---');
check('HTML 包含 contentImportTags', html.includes('id="contentImportTags"'), '缺少 tags 输入框');
check('tags placeholder 正确', html.includes('placeholder="逗号分隔，如：笔记,Phase3,决策"'), 'placeholder 不正确');

// === 2. AI checkbox 存在且默认禁用 ===
console.log('\n--- 2. AI checkbox 存在且默认禁用 ---');
check('HTML 包含 contentImportAiAnalyze', html.includes('id="contentImportAiAnalyze"'), '缺少 AI checkbox');
check('AI checkbox 默认 disabled', html.includes('id="contentImportAiAnalyze" disabled'), 'AI checkbox 未默认禁用');
check('包含 AI 提示 span', html.includes('id="contentImportAiHint"'), '缺少 AI 提示 span');

// === 3. 提交逻辑传 tags ===
console.log('\n--- 3. 提交逻辑传 tags ---');
// 提取 form.onsubmit 逻辑（可能跨多行）
const submitStart = html.indexOf('form.onsubmit=async event');
const submitEnd = html.indexOf('};', submitStart);
const submitBlock = html.substring(submitStart, submitEnd + 2);
check('找到提交逻辑', submitBlock.length > 100, `提交逻辑长度: ${submitBlock.length}`);
if (submitBlock.length > 100) {
  check('文件模式传 tags', submitBlock.includes("formData.append('tags'"), '文件模式未传 tags');
  check('文本模式传 tags', submitBlock.includes('tags:tagsInput.value'), '文本模式未传 tags');
} else {
  check('文件模式传 tags', false); check('文本模式传 tags', false);
}

// === 4. AI 分析调用逻辑 ===
console.log('\n--- 4. AI 分析调用逻辑 ---');
check('提交逻辑中检查 aiCheckbox.checked', submitBlock.includes('aiCheckbox.checked'), '未检查 AI checkbox 状态');
check('提交逻辑中检查 aiCheckbox.disabled', submitBlock.includes('aiCheckbox.disabled'), '未检查 AI checkbox disabled');
check('调用 analyze-import', submitBlock.includes('/api/model/analyze-import'), '未调用 analyze-import');
check('AI 结果填充 kind', submitBlock.includes("document.getElementById('contentImportKind').value"), '未填充 kind');
check('AI 结果填充 tags', submitBlock.includes('tagsInput.value=merged.join'), '未填充 tags');
check('AI 结果填充 title', submitBlock.includes('title.value=analysis.summary'), '未填充 title');
check('AI 失败有降级提示', submitBlock.includes('AI 分析失败'), '缺少失败提示');

// === 5. checkModelConnection 函数存在 ===
console.log('\n--- 5. checkModelConnection 函数存在 ---');
check('包含 checkModelConnection 函数定义', html.includes('async function checkModelConnection'), '缺少 checkModelConnection');
check('打开弹窗时调用 checkModelConnection', html.includes('dialog.showModal();checkModelConnection()'), '打开弹窗时未调用 checkModelConnection');
check('检查 /api/model-config', html.includes('/api/model-config'), '未检查 model-config');
check('未连接时显示提示', html.includes("'请先在模型设置中配置AI连接'"), '缺少未连接提示');

// === 6. 后端文件模式提取 tags ===
console.log('\n--- 6. 后端文件模式提取 tags ---');
const serverJs = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');
check('后端文件模式提取 tags', serverJs.includes('tags: fields.tags'), '后端文件模式未提取 tags');
check('后端调用 sanitizeNoteInput 传入 tags', serverJs.includes('tags: input.tags'), '后端未传入 tags 到 sanitizeNoteInput');

console.log('\n' + '='.repeat(60));
console.log(`导入弹窗增强: ${passed} passed, ${failed} failed`);
console.log('='.repeat(60));
process.exit(failed > 0 ? 1 : 0);
