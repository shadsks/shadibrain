const test = require("node:test");
const assert = require("node:assert/strict");
const { select, recover, parser } = require("./selection");
const samples = {
 small: Buffer.from("ok"),
 malformed: Buffer.from([255,0,10]),
 unicode: Buffer.from("測試😀\r\n".repeat(100)),
 large: Buffer.from("progress 123456789\n".repeat(50000)+"FAIL kept\n    at foo:12\nconstraint: never delete\n"),
 context: Buffer.from(JSON.stringify({constraints:["never delete"],content:"你好"})),
};
for (const [name, input] of Object.entries(samples)) test(name, () => {
 const result = select(input);
 assert.deepEqual(recover(result),input);
 assert.deepEqual(result,select(input));
 assert.equal(result.chosen_bytes,result.output.length);
 assert.ok(result.chosen_bytes<=input.length);
 assert.equal(result.mode,["unicode","large"].includes(name)?"runs":"raw");
 if(name==="large") assert.match(result.output.toString(),/FAIL kept.*at foo:12.*never delete/s);
 console.log(name,JSON.stringify({...result,output:undefined}));
});
test("corruption rejected",()=>{
 const result=select(samples.large);
 result.output[0]^=1;
 assert.throws(()=>recover(result));
});
test("parse each distinct string once including errors",()=>{
 let calls=0;
 const parse=parser(s=>{calls++;return JSON.parse(s)});
 for(let i=0;i<3;i++){
  assert.deepEqual(parse("{}"),{});
  assert.throws(()=>parse("{"));
 }
 assert.equal(calls,2);
});

test("nonadjacent repeated evidence restores original order", () => {
	const input = Buffer.from(("progress long line\nFAIL second line\n").repeat(100));
	const result = select(input);
	assert.equal(result.mode, "runs");
	assert.deepEqual(recover(result), input);
});

test("runs must beat unframed raw including header and recovery", () => {
	const small = Buffer.from("abc\n".repeat(20));
	assert.ok(select(small).proposed_bytes < small.length);
	assert.equal(select(small).mode, "raw");
	const raw = samples.unicode;
	const { output, ...header } = select(raw);
	const margin = raw.length - output.length - Buffer.byteLength(JSON.stringify(header) + "\n");
	assert.ok(margin > 0);
	assert.equal(select(raw, margin).mode, "raw");
	assert.equal(select(raw, margin - 1).mode, "runs");
	assert.deepEqual(recover(select(raw, margin - 1)), raw);
});
