import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {fromMarkdown} from "mdast-util-from-markdown";
import {parse} from "yaml";

export const reference=readFileSync(new URL("../../docs/core-configuration-target.ru.md",import.meta.url),"utf8");
// Нумерация в порядке справочника, включая два списка задач Markdown.
const {children}=fromMarkdown(reference);
const fragments=children.filter(node=>node.type==="code").map(node=>{
  assert.ok(["yaml","markdown"].includes(node.lang));
  return node.lang==="yaml"?parse(node.value+"\n"):node.value+"\n";
});
assert.equal(fragments.length,17);
export const example=number=>structuredClone(fragments[number-1]);

// Целевые примеры в цитатах не меняют номера исторических C01–C17.
const current=children.filter(node=>node.type==="blockquote")
  .flatMap(block=>block.children.filter(node=>node.type==="code")).map(node=>{
    assert.equal(node.lang,"yaml");
    return parse(node.value,{maxAliasCount:0});
  });
assert.equal(current.length,3);
export const targetExamples=()=>structuredClone(current);
