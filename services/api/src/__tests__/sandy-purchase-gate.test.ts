import {test,mock} from "node:test";
import assert from "node:assert/strict";
mock.module("../lib/db.js",{namedExports:{query:async()=>({rows:[]})}});
mock.module("../lib/llm.js",{namedExports:{chatCompletion:async()=>({content:""})}});
mock.module("../lib/observability/logger.js",{namedExports:{logEvent:()=>{}}});
mock.module("../lib/browser-agent/cdp.js",{namedExports:{ensureBrowser:async()=>"",Cdp:class{}}});
mock.module("../lib/browser-agent/cursor-bus.js",{namedExports:{emitCursor:()=>{}}});
const {isPurchaseControl,purchaseApprovedBy}=await import("../lib/browser-agent/agent.js");
const summary={role:"assistant",content:"Pad thai x1, total $23.41 with tip, to home, Visa ending 4242. Say yes, place it.",awaiting_reply:true};

test("final purchase and payment controls are recognised",()=>{
 for(const label of ["Place Order","Place your order $23.41","Pay now","Buy now with 1-Click","Submit order","Complete purchase","Confirm and pay","Order now"])assert.equal(isPurchaseControl(label),true,label);
 for(const label of ["Add to cart","View cart","Continue to checkout","Order history","Search","Save address"])assert.equal(isPurchaseControl(label),false,label);
});

test("only an approving reply to a priced order summary unlocks a purchase click",()=>{
 assert.equal(purchaseApprovedBy([summary],"yes, place it"),true);
 assert.equal(purchaseApprovedBy([summary],"Go ahead"),true);
 assert.equal(purchaseApprovedBy([summary],"no, remove the drink"),false);
 assert.equal(purchaseApprovedBy([{...summary,content:"Which restaurant do you want?"}],"yes"),false);
 assert.equal(purchaseApprovedBy([{...summary,awaiting_reply:false}],"yes, place it"),false);
 assert.equal(purchaseApprovedBy([summary,{role:"assistant",content:"Added to cart."}],"yes, place it"),false);
 assert.equal(purchaseApprovedBy([],"yes, place it"),false);
});
