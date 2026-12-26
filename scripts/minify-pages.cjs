#!/usr/bin/env node
'use strict';
// v971：拷贝完成后压缩 dist/app.js 与 dist/styles.css（源文件 app.js / styles.css 保持可读）。
// JS 口径：只压缩空白 + 标识符；不改属性名、不做语法折叠、不打包。
// CSS 口径：只压缩空白。
// 统一 UTF-8，保留许可注释（@license / @preserve / /*! ... */）；任一语法出错即停止且不写回半成品。
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function loadEsbuild(root) {
  const modulePath = path.join(root || ROOT, 'tools-src', 'icons', 'node_modules', 'esbuild');
  try {
    return require(modulePath);
  } catch (error) {
    throw new Error('未找到项目内 esbuild（tools-src/icons/node_modules/esbuild）：' + ((error && error.message) || error));
  }
}

// 仅允许这两个开关，明确关闭语法折叠（minifySyntax:false）；esbuild 不改属性名。
const JS_OPTIONS = Object.freeze({
  loader: 'js',
  charset: 'utf8',
  legalComments: 'inline',
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: false
});
const CSS_OPTIONS = Object.freeze({
  loader: 'css',
  charset: 'utf8',
  legalComments: 'inline',
  minifyWhitespace: true
});

function transformOrThrow(esbuild, code, options, label) {
  let result;
  try {
    result = esbuild.transformSync(code, options);
  } catch (error) {
    const details = error && Array.isArray(error.errors) && error.errors.length
      ? error.errors.map(function(item) {
        const where = item.location
          ? [item.location.file || label, item.location.line, item.location.column].filter(function(part) { return part !== undefined && part !== ''; }).join(':')
          : '';
        return (item.text || 'syntax error') + (where ? ' (' + where + ')' : '');
      }).join('; ')
      : String((error && error.message) || error);
    throw new Error('压缩失败（' + label + '）：' + details);
  }
  if (result && Array.isArray(result.errors) && result.errors.length) {
    throw new Error('压缩失败（' + label + '）：' + result.errors.map(function(item) { return item.text || 'syntax error'; }).join('; '));
  }
  return result.code;
}

function minifyJs(esbuild, code, label) {
  return transformOrThrow(esbuild, code, JS_OPTIONS, label || 'app.js');
}

function minifyCss(esbuild, code, label) {
  return transformOrThrow(esbuild, code, CSS_OPTIONS, label || 'styles.css');
}

function minifyPages(root) {
  const base = root || ROOT;
  const esbuild = loadEsbuild(base);
  const targets = [
    { file: path.join(base, 'dist', 'app.js'), kind: 'js' },
    { file: path.join(base, 'dist', 'styles.css'), kind: 'css' }
  ];
  // 先在内存里全部变换成功，再统一写回；任一文件出错都停止，不留下半成品。
  const outputs = targets.map(function(target) {
    if (!fs.existsSync(target.file)) throw new Error('找不到待压缩文件：' + path.relative(base, target.file));
    const source = fs.readFileSync(target.file, 'utf8');
    const code = target.kind === 'js'
      ? minifyJs(esbuild, source, path.relative(base, target.file))
      : minifyCss(esbuild, source, path.relative(base, target.file));
    return { file: target.file, code: code };
  });
  outputs.forEach(function(output) {
    fs.writeFileSync(output.file, output.code, 'utf8');
  });
  return outputs;
}

if (require.main === module) {
  try {
    minifyPages(ROOT);
  } catch (error) {
    console.error('[minify-pages] ' + ((error && error.message) || error));
    process.exit(1);
  }
}

module.exports = { JS_OPTIONS, CSS_OPTIONS, loadEsbuild, minifyJs, minifyCss, minifyPages };
